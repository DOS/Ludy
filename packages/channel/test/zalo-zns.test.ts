// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for the Zalo ZNS booking reminder adapter (#6829):
// - Sends only fixed Zalo-approved template_id + structured template_data to https://business.openapi.zalo.me/message/template
// - Validates normalized Vietnamese mobile numbers (84xxxxxxxxx) and template IDs before calling Zalo
// - Maps Zalo ZNS error codes (token, insufficient balance, invalid template, invalid phone, rate limit, network) cleanly
import { describe, expect, it } from 'vitest';
import { ZaloOaPublisher } from '../src/zalo.ts';

const SECRET = JSON.stringify({ accessToken: 'oa_token_test', refreshToken: 'oa_refresh_test' });
const CONFIG = { appId: '123456789', appSecret: 'test_secret' };
const BASE_INPUT = {
  secret: SECRET,
  phone: '84901234567',
  templateId: 'tmpl_booking_01',
  templateData: {
    customer_name: 'Nguyen Van A',
    booking_title: 'Tu van thue',
    booking_time: '09:00 10/12/2026',
    business_name: 'Cong ty ABC',
    booking_location: 'https://meet.example.test/abc',
  },
  trackingId: '00000000-0000-4000-8000-000000000001',
};

describe('ZaloOaPublisher.sendZnsTemplate (#6829)', () => {
  it('posts fixed template_id and structured template_data to business.openapi.zalo.me with access_token header', async () => {
    let seenUrl = '';
    let seenHeaders: Record<string, string> = {};
    let seenBody: Record<string, unknown> = {};
    const pub = new ZaloOaPublisher(CONFIG, async (url, init) => {
      seenUrl = String(url);
      seenHeaders = Object.fromEntries(new Headers(init?.headers).entries());
      seenBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      return new Response(JSON.stringify({ error: 0, message: 'Success', data: { msg_id: 'zns_msg_123' } }), { status: 200 });
    });
    const res = await pub.sendZnsTemplate(BASE_INPUT);
    expect(res).toEqual({ kind: 'sent', msgId: 'zns_msg_123' });
    expect(seenUrl).toBe('https://business.openapi.zalo.me/message/template');
    expect(seenHeaders.access_token).toBe('oa_token_test');
    expect(seenBody).toEqual({
      phone: '84901234567',
      template_id: 'tmpl_booking_01',
      template_data: {
        customer_name: 'Nguyen Van A',
        booking_title: 'Tu van thue',
        booking_time: '09:00 10/12/2026',
        business_name: 'Cong ty ABC',
        booking_location: 'https://meet.example.test/abc',
      },
      tracking_id: '00000000-0000-4000-8000-000000000001',
    });
  });

  it('refuses invalid phone numbers and invalid template IDs locally without calling Zalo', async () => {
    let calls = 0;
    const pub = new ZaloOaPublisher(CONFIG, async () => {
      calls++;
      return new Response('{}', { status: 200 });
    });
    expect(await pub.sendZnsTemplate({ ...BASE_INPUT, phone: '0901234567' })).toEqual({ kind: 'failed', code: 'ZALO_ZNS_PHONE_INVALID' });
    expect(await pub.sendZnsTemplate({ ...BASE_INPUT, templateId: 'bad template!' })).toEqual({ kind: 'failed', code: 'ZALO_ZNS_TEMPLATE_INVALID' });
    expect(await pub.sendZnsTemplate({ ...BASE_INPUT, secret: '{}' })).toEqual({ kind: 'failed', code: 'NO_ACCESS_TOKEN' });
    expect(calls).toBe(0);
  });

  it('maps Zalo ZNS balance, template, token, and server errors into failed vs unknown outcomes', async () => {
    const run = async (status: number, body: unknown) => {
      const pub = new ZaloOaPublisher(CONFIG, async () => new Response(JSON.stringify(body), { status }));
      return pub.sendZnsTemplate(BASE_INPUT);
    };
    expect(await run(200, { error: -112, message: 'Insufficient balance' })).toMatchObject({ kind: 'failed', code: 'ZALO_ZNS_INSUFFICIENT_BALANCE' });
    expect(await run(200, { error: -108, message: 'Template not approved' })).toMatchObject({ kind: 'failed', code: 'ZALO_ZNS_TEMPLATE_INVALID' });
    expect(await run(200, { error: -216, message: 'Token expired' })).toMatchObject({ kind: 'failed', code: 'ZALO_TOKEN_REFUSED' });
    expect(await run(502, { message: 'Bad gateway' })).toMatchObject({ kind: 'unknown', code: 'HTTP_502' });
  });

  it('sends order notice template_data maps without booking fields and refuses empty maps (#8178)', async () => {
    let seenBody: Record<string, unknown> = {};
    const pub = new ZaloOaPublisher(CONFIG, async (_url, init) => {
      seenBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      return new Response(JSON.stringify({ error: 0, message: 'Success', data: { msg_id: 'zns_order_msg_1' } }), { status: 200 });
    });
    const res = await pub.sendZnsTemplate({
      ...BASE_INPUT,
      templateId: 'tmpl_order_shipped_01',
      templateData: { order_code: 'DH-2026-0003', tracking: 'GHN-ZNS-003', carrier: 'GHN' },
    });
    expect(res).toEqual({ kind: 'sent', msgId: 'zns_order_msg_1' });
    expect(seenBody).toEqual({
      phone: '84901234567',
      template_id: 'tmpl_order_shipped_01',
      template_data: { order_code: 'DH-2026-0003', tracking: 'GHN-ZNS-003', carrier: 'GHN' },
      tracking_id: '00000000-0000-4000-8000-000000000001',
    });
    expect(await pub.sendZnsTemplate({ ...BASE_INPUT, templateData: {} })).toEqual({ kind: 'failed', code: 'ZALO_ZNS_TEMPLATE_INVALID' });
  });
});
