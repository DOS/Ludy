// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Zalo OA share-info card sending (`request_user_info`) and `user_submit_info` webhook parsing (#8183).
import { describe, expect, it } from 'vitest';
import { ZaloOaPublisher, parseZaloShareInfoEvent, type Fetch } from '../src/index.ts';

const APP = { appId: '123456789', appSecret: 'test-zalo-secret-not-real' };
const SECRET = JSON.stringify({ accessToken: 'zalo-access-token-test', refreshToken: 'zalo-refresh-token-test' });
const bytes = (obj: unknown) => new TextEncoder().encode(JSON.stringify(obj));

describe('parseZaloShareInfoEvent (#8183)', () => {
  it('parses a valid user_submit_info payload with string or numeric phone and deterministic eventKey', () => {
    const ts = '1788300000000';
    const parsed = parseZaloShareInfoEvent(
      bytes({
        app_id: APP.appId,
        event_name: 'user_submit_info',
        timestamp: ts,
        sender: { id: 'zalo-user-42' },
        recipient: { id: 'oa-99' },
        info: {
          name: '  Nguyen Thi Lan\u0000 ',
          phone: 84900000111,
          address: '123 Le Loi, Q1',
        },
      }),
    );
    expect(parsed).toEqual({
      accountId: 'oa-99',
      userId: 'zalo-user-42',
      eventKey: `zalo_submit:zalo-user-42:${ts}`,
      at: new Date(Number(ts)).toISOString(),
      name: 'Nguyen Thi Lan',
      phone: '84900000111',
      address: '123 Le Loi, Q1',
    });
  });

  it('ignores non-user_submit_info events, empty info, malformed JSON, and oversized bodies', () => {
    expect(
      parseZaloShareInfoEvent(
        bytes({
          event_name: 'user_send_text',
          timestamp: '1788300000000',
          sender: { id: 'u1' },
          recipient: { id: 'oa-1' },
          info: { phone: '0900000111' },
        }),
      ),
    ).toBeNull();
    expect(
      parseZaloShareInfoEvent(
        bytes({
          event_name: 'user_submit_info',
          timestamp: '1788300000000',
          sender: { id: 'u1' },
          recipient: { id: 'oa-1' },
          info: { name: '   ', phone: '', address: null },
        }),
      ),
    ).toBeNull();
    expect(parseZaloShareInfoEvent(new TextEncoder().encode('not-json'))).toBeNull();
    expect(parseZaloShareInfoEvent(new Uint8Array(65 * 1024))).toBeNull();
  });
});

describe('ZaloConversations.reply with shareInfoCard (#8183)', () => {
  it('sends the fixed request_user_info consultation template without free-form text', async () => {
    const calls: Array<{ url: string; headers: Headers; body: unknown }> = [];
    const fetchImpl: Fetch = async (input, init) => {
      calls.push({
        url: String(input),
        headers: new Headers(init?.headers),
        body: JSON.parse(String(init?.body)),
      });
      return new Response(
        JSON.stringify({ error: 0, message: 'Success', data: { message_id: 'zm-share-card-1', user_id: 'u-55' } }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    };
    const adapter = new ZaloOaPublisher(APP, fetchImpl).conversations;
    const result = await adapter.reply({
      externalAccountId: 'oa-99',
      secret: SECRET,
      kind: 'direct',
      threadId: 'u-55',
      postId: null,
      contactId: 'u-55',
      lastInboundAt: new Date().toISOString(),
      text: 'ignored-free-text',
      callKey: 'call-share-1',
      shareInfoCard: {
        title: 'Chia sẻ thông tin liên hệ',
        subtitle: 'Chia sẻ thông tin để shop giao hàng và chăm sóc',
      },
    });
    expect(result).toEqual({ kind: 'accepted', externalId: 'zm-share-card-1' });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe('https://openapi.zalo.me/v3.0/oa/message/cs');
    expect(calls[0]!.headers.get('access_token')).toBe('zalo-access-token-test');
    expect(calls[0]!.body).toEqual({
      recipient: { user_id: 'u-55' },
      message: {
        attachment: {
          type: 'template',
          payload: {
            template_type: 'request_user_info',
            elements: [
              {
                title: 'Chia sẻ thông tin liên hệ',
                subtitle: 'Chia sẻ thông tin để shop giao hàng và chăm sóc',
              },
            ],
          },
        },
      },
    });
  });
});
