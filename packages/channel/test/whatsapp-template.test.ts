// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for WhatsApp Business outbound template delivery (#9795):
// - Verifies POST /{phoneNumberId}/messages payload shape (type: 'template', ordered body params, sanitization).
// - Verifies SSRF/host-allowlisted Meta Graph egress + Bearer auth + appsecret_proof.
// - Verifies deterministic provider refusals map to 'failed' (releasing VND cap) while 5xx/network/missing-id map to 'unknown' (keeping cap).
import { describe, expect, it } from 'vitest';
import { Graph } from '../src/meta.ts';
import { WhatsAppConversations } from '../src/whatsapp-conversation.ts';

const SECRET = JSON.stringify({ accessToken: 'EAABtest_token_12345678901234567890', wabaId: '100200300400' });
const PHONE_NUMBER_ID = '998877665544';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('WhatsAppConversations.sendTemplate (#9795)', () => {
  it('posts a structured template payload to Meta Graph and returns sent with wamid', async () => {
    let capturedUrl = '';
    let capturedAuth = '';
    let capturedBody: Record<string, unknown> | null = null;
    const adapter = new WhatsAppConversations(
      new Graph('test-app-secret', 'v24.0', async (input, init) => {
        capturedUrl = typeof input === 'string' ? input : input.toString();
        const headers = new Headers(init?.headers);
        capturedAuth = headers.get('authorization') ?? '';
        capturedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        return jsonResponse({ messages: [{ id: 'wamid.HBgNODQ5MDEyMzQ1NjcVAgARGBI5' }] });
      }),
    );

    const res = await adapter.sendTemplate({
      secret: SECRET,
      externalAccountId: PHONE_NUMBER_ID,
      phone: '84901234567',
      templateName: 'ludy_order_confirm_v1',
      languageCode: 'vi',
      bodyParams: ['Nguyen Van A', 'SO-001\n\t   extra    spaces', '250000.00 VND'],
    });

    expect(res).toEqual({ kind: 'sent', msgId: 'wamid.HBgNODQ5MDEyMzQ1NjcVAgARGBI5' });
    expect(capturedUrl).toMatch(/^https:\/\/graph\.facebook\.com\/v24\.0\/998877665544\/messages\?appsecret_proof=[0-9a-f]{64}$/);
    expect(capturedAuth).toBe('Bearer EAABtest_token_12345678901234567890');
    expect(capturedBody).toEqual({
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: '84901234567',
      type: 'template',
      template: {
        name: 'ludy_order_confirm_v1',
        language: { code: 'vi' },
        components: [
          {
            type: 'body',
            parameters: [
              { type: 'text', text: 'Nguyen Van A' },
              { type: 'text', text: 'SO-001   extra   spaces' },
              { type: 'text', text: '250000.00 VND' },
            ],
          },
        ],
      },
    });
  });

  it('refuses invalid recipient, template name, language, or missing token locally without calling fetch', async () => {
    let calls = 0;
    const adapter = new WhatsAppConversations(
      new Graph('test-app-secret', 'v24.0', async () => {
        calls += 1;
        return jsonResponse({});
      }),
    );

    expect(
      await adapter.sendTemplate({
        secret: 'not-json',
        externalAccountId: PHONE_NUMBER_ID,
        phone: '84901234567',
        templateName: 'ludy_order_confirm_v1',
        languageCode: 'vi',
        bodyParams: ['A'],
      }),
    ).toEqual({ kind: 'failed', code: 'NO_WHATSAPP_TOKEN' });

    expect(
      await adapter.sendTemplate({
        secret: SECRET,
        externalAccountId: PHONE_NUMBER_ID,
        phone: 'bad-phone',
        templateName: 'ludy_order_confirm_v1',
        languageCode: 'vi',
        bodyParams: ['A'],
      }),
    ).toEqual({ kind: 'failed', code: 'WA_BAD_RECIPIENT' });

    expect(
      await adapter.sendTemplate({
        secret: SECRET,
        externalAccountId: PHONE_NUMBER_ID,
        phone: '84901234567',
        templateName: 'Invalid Template Name!',
        languageCode: 'vi',
        bodyParams: ['A'],
      }),
    ).toEqual({ kind: 'failed', code: 'WA_BAD_TEMPLATE' });

    expect(
      await adapter.sendTemplate({
        secret: SECRET,
        externalAccountId: PHONE_NUMBER_ID,
        phone: '84901234567',
        templateName: 'ludy_order_confirm_v1',
        languageCode: 'bad_lang',
        bodyParams: ['A'],
      }),
    ).toEqual({ kind: 'failed', code: 'WA_BAD_LANGUAGE' });

    expect(calls).toBe(0);
  });

  it('maps deterministic Meta template and recipient refusals to failed so cap is refunded', async () => {
    const adapter = new WhatsAppConversations(
      new Graph('test-app-secret', 'v24.0', async () =>
        jsonResponse({ error: { message: 'Template does not exist', code: 132001 } }, 400),
      ),
    );

    const res = await adapter.sendTemplate({
      secret: SECRET,
      externalAccountId: PHONE_NUMBER_ID,
      phone: '84901234567',
      templateName: 'ludy_order_confirm_v1',
      languageCode: 'vi',
      bodyParams: ['A'],
    });
    expect(res).toEqual({ kind: 'failed', code: 'WA_132001' });
  });

  it('maps 5xx, network failure, and missing message id to unknown so cap stays reserved', async () => {
    const serverErr = new WhatsAppConversations(
      new Graph('test-app-secret', 'v24.0', async () => jsonResponse({ error: { message: 'Internal error' } }, 500)),
    );
    expect(
      (
        await serverErr.sendTemplate({
          secret: SECRET,
          externalAccountId: PHONE_NUMBER_ID,
          phone: '84901234567',
          templateName: 'ludy_order_confirm_v1',
          languageCode: 'vi',
          bodyParams: ['A'],
        })
      ).kind,
    ).toBe('unknown');

    const netErr = new WhatsAppConversations(
      new Graph('test-app-secret', 'v24.0', async () => {
        throw new Error('ECONNRESET');
      }),
    );
    expect(
      (
        await netErr.sendTemplate({
          secret: SECRET,
          externalAccountId: PHONE_NUMBER_ID,
          phone: '84901234567',
          templateName: 'ludy_order_confirm_v1',
          languageCode: 'vi',
          bodyParams: ['A'],
        })
      ).kind,
    ).toBe('unknown');

    const missingId = new WhatsAppConversations(
      new Graph('test-app-secret', 'v24.0', async () => jsonResponse({ messages: [{}] })),
    );
    expect(
      await missingId.sendTemplate({
        secret: SECRET,
        externalAccountId: PHONE_NUMBER_ID,
        phone: '84901234567',
        templateName: 'ludy_order_confirm_v1',
        languageCode: 'vi',
        bodyParams: ['A'],
      }),
    ).toEqual({ kind: 'unknown', code: 'WA_NO_MESSAGE_ID' });
  });
});
