// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import { ZaloOaPublisher, isZaloBroadcastStopText, parseZaloUnfollowEvent, type Fetch } from '../src/index.ts';

const APP = { appId: '990001', appSecret: 'test-zalo-secret' };
const SECRET = JSON.stringify({ accessToken: 'test-access', refreshToken: 'test-refresh' });

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('ZaloOaPublisher.sendBroadcast (#8182)', () => {
  it('sends promotion payload with text, optional banner image, and https button to deduplicated followers', async () => {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const fetchImpl: Fetch = async (input, init) => {
      calls.push({ url: String(input), body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown> });
      return jsonResponse({ error: 0, message: 'Success', data: { message_id: `msg_${calls.length}` } });
    };
    const publisher = new ZaloOaPublisher(APP, fetchImpl);
    const res = await publisher.sendBroadcast({
      secret: SECRET,
      recipientUserIds: ['u1', 'u2', 'u1'],
      body: 'Flash sale this Friday!',
      imageUrl: 'https://cdn.example.com/banner.jpg',
      button: { label: 'View offer', url: 'https://shop.example.com/friday' },
    });
    expect(res).toEqual({ kind: 'sent', externalBroadcastId: 'msg_1', sentCount: 2, failedCount: 0 });
    expect(calls).toHaveLength(2);
    expect(calls[0]?.url).toBe('https://openapi.zalo.me/v3.0/oa/message/promotion');
    expect(calls[0]?.body).toEqual({
      recipient: { user_id: 'u1' },
      message: {
        attachment: {
          type: 'template',
          payload: {
            template_type: 'promotion',
            elements: [
              { type: 'banner', image_url: 'https://cdn.example.com/banner.jpg' },
              { type: 'text', align: 'left', content: 'Flash sale this Friday!' },
            ],
            buttons: [
              {
                title: 'View offer',
                type: 'oa.open.url',
                payload: { url: 'https://shop.example.com/friday' },
              },
            ],
          },
        },
      },
    });
  });

  it('rejects non-https button or image URLs before making any network call', async () => {
    let called = false;
    const publisher = new ZaloOaPublisher(APP, async () => {
      called = true;
      return jsonResponse({ error: 0, data: {} });
    });
    const badButton = await publisher.sendBroadcast({
      secret: SECRET,
      recipientUserIds: ['u1'],
      body: 'Hello',
      button: { label: 'Click', url: 'http://insecure.example.com' },
    });
    expect(badButton).toEqual({ kind: 'failed', code: 'ZALO_BROADCAST_BUTTON_INVALID', sentCount: 0, failedCount: 0 });
    const badImage = await publisher.sendBroadcast({
      secret: SECRET,
      recipientUserIds: ['u1'],
      body: 'Hello',
      imageUrl: 'http://insecure.example.com/img.png',
    });
    expect(badImage).toEqual({ kind: 'failed', code: 'ZALO_BROADCAST_IMAGE_INVALID', sentCount: 0, failedCount: 0 });
    expect(called).toBe(false);
  });

  it('skips per-user unfollowed/blocked errors (-213/-232) and continues to remaining followers', async () => {
    let n = 0;
    const publisher = new ZaloOaPublisher(APP, async () => {
      n += 1;
      if (n === 1) return jsonResponse({ error: -213, message: 'User is not following OA' });
      return jsonResponse({ error: 0, data: { message_id: 'msg_ok' } });
    });
    const res = await publisher.sendBroadcast({
      secret: SECRET,
      recipientUserIds: ['u_left', 'u_active'],
      body: 'Weekend menu update',
    });
    expect(res).toEqual({ kind: 'sent', externalBroadcastId: 'msg_ok', sentCount: 1, failedCount: 1 });
  });

  it('stops immediately as unknown when a fatal OA error happens after partial delivery', async () => {
    let n = 0;
    const publisher = new ZaloOaPublisher(APP, async () => {
      n += 1;
      if (n === 1) return jsonResponse({ error: 0, data: { message_id: 'msg_1' } });
      return jsonResponse({ error: -223, message: 'Quota exceeded' });
    });
    const res = await publisher.sendBroadcast({
      secret: SECRET,
      recipientUserIds: ['u1', 'u2', 'u3'],
      body: 'Weekend menu update',
    });
    expect(res.kind).toBe('unknown');
    if (res.kind === 'unknown') {
      expect(res.code).toBe('ZALO_BROADCAST_QUOTA');
      expect(res.sentCount).toBe(1);
      expect(res.failedCount).toBe(2);
    }
    expect(n).toBe(2);
  });

  it('returns unknown without incrementing sentCount when HTTP 200 omits message_id', async () => {
    const fetchImpl: Fetch = async () => jsonResponse({ error: 0, message: 'Success', data: {} });
    const publisher = new ZaloOaPublisher(APP, fetchImpl);
    const res = await publisher.sendBroadcast({
      secret: SECRET,
      recipientUserIds: ['u1', 'u2'],
      body: 'Update',
    });
    expect(res).toEqual({
      kind: 'unknown',
      code: 'ZALO_BROADCAST_NO_MSG_ID',
      sentCount: 0,
      failedCount: 2,
    });
  });

  it('honors beforeBatch opt-out skips and refreshed image URLs', async () => {
    const called: Array<{ userId: string; imageUrl?: string }> = [];
    const fetchImpl: Fetch = async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        recipient: { user_id: string };
        message: { attachment: { payload: { elements: Array<{ type: string; image_url?: string }> } } };
      };
      const banner = body.message.attachment.payload.elements.find((e) => e.type === 'banner');
      called.push({ userId: body.recipient.user_id, ...(banner?.image_url ? { imageUrl: banner.image_url } : {}) });
      return jsonResponse({ error: 0, message: 'Success', data: { message_id: `m_${called.length}` } });
    };
    const publisher = new ZaloOaPublisher(APP, fetchImpl);
    const res = await publisher.sendBroadcast({
      secret: SECRET,
      recipientUserIds: ['u1', 'u2', 'u3'],
      body: 'Promo',
      imageUrl: 'https://cdn.example.com/old.jpg',
      beforeBatch: async () => ({
        allow: true,
        skipUserIds: new Set(['u2']),
        imageUrl: 'https://cdn.example.com/fresh.jpg',
      }),
    });
    expect(res).toEqual({ kind: 'sent', externalBroadcastId: 'm_1', sentCount: 2, failedCount: 1 });
    expect(called).toEqual([
      { userId: 'u1', imageUrl: 'https://cdn.example.com/fresh.jpg' },
      { userId: 'u3', imageUrl: 'https://cdn.example.com/fresh.jpg' },
    ]);
  });
});

describe('Zalo unfollow and opt-out helpers (#8182)', () => {
  it('parses Zalo OA unfollow webhook notices and ignores other events', () => {
    const unfollowBody = new TextEncoder().encode(
      JSON.stringify({
        event_name: 'unfollow',
        oa_id: '99887766',
        follower: { id: 'follower_123' },
        timestamp: '1760000000000',
      }),
    );
    const parsed = parseZaloUnfollowEvent(unfollowBody);
    expect(parsed).toEqual({
      accountId: '99887766',
      userId: 'follower_123',
      at: new Date(1760000000000).toISOString(),
    });
    const msgBody = new TextEncoder().encode(JSON.stringify({ event_name: 'user_send_text', timestamp: '1760000000000' }));
    expect(parseZaloUnfollowEvent(msgBody)).toBeNull();
  });

  it('matches explicit standalone Vietnamese and English opt-out messages without false positives', () => {
    expect(isZaloBroadcastStopText('STOP')).toBe(true);
    expect(isZaloBroadcastStopText('  Hủy đăng ký! ')).toBe(true);
    expect(isZaloBroadcastStopText('Ngừng nhận tin')).toBe(true);
    expect(isZaloBroadcastStopText('tắt thông báo')).toBe(true);
    expect(isZaloBroadcastStopText('unsubscribe')).toBe(true);
    expect(isZaloBroadcastStopText('Please stop by our shop tomorrow')).toBe(false);
    expect(isZaloBroadcastStopText('Đừng hủy đơn hàng của mình')).toBe(false);
  });
});
