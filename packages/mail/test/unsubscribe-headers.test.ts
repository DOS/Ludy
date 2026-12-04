// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for RFC 2369 / RFC 8058 List-Unsubscribe and List-Unsubscribe-Post headers across mail adapters (#543).
import { describe, expect, it } from 'vitest';
import { buildUnsubscribeHeaders, createResendProvider } from '../src/index.ts';

describe('List-Unsubscribe headers (#543)', () => {
  it('formats sanitized List-Unsubscribe and List-Unsubscribe-Post headers and drops injection payloads', () => {
    const headers = buildUnsubscribeHeaders({
      listUnsubscribe: [
        'https://app.example.com/-/u/abc123\r\nBcc: evil@example.com',
        'https://app.example.com/-/u/valid-token-123',
        'mailto:unsubscribe+tok123@in.example.com',
        'javascript:alert(1)',
      ],
      listUnsubscribePost: true,
    });
    expect(headers).toEqual({
      'List-Unsubscribe': '<https://app.example.com/-/u/valid-token-123>, <mailto:unsubscribe+tok123@in.example.com>',
      'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
    });
    expect(headers['List-Unsubscribe']).not.toContain('Bcc:');
    expect(headers['List-Unsubscribe']).not.toContain('javascript:');
    expect(headers['List-Unsubscribe']).not.toMatch(/[\r\n]/);

    // Without a valid HTTPS URL (mailto only), List-Unsubscribe-Post is omitted.
    const mailtoOnly = buildUnsubscribeHeaders({
      listUnsubscribe: ['https://app.example.com/-/u/bad url', 'mailto:unsubscribe+tok123@in.example.com'],
      listUnsubscribePost: true,
    });
    expect(mailtoOnly).toEqual({
      'List-Unsubscribe': '<mailto:unsubscribe+tok123@in.example.com>',
    });
  });

  it('forwards List-Unsubscribe and List-Unsubscribe-Post in Resend headers', async () => {
    const calls: Array<{ body: string }> = [];
    const provider = createResendProvider({
      apiKey: 're_test',
      from: 'Ludy <noreply@mail.example.com>',
      fetch: (async (_url: URL | string, init?: RequestInit) => {
        calls.push({ body: String(init?.body ?? '') });
        return Response.json({ id: 'em_unsub_1' });
      }) as typeof fetch,
    });
    const res = await provider.send({
      to: 'khach@example.test',
      subject: 'Khuyến mãi tháng 12',
      text: 'Noi dung',
      html: '<p>Noi dung</p>',
      messageId: '<m1@mail.example.com>',
      listUnsubscribe: ['https://app.example.com/-/u/tok1', 'mailto:unsubscribe+tok2@in.example.com'],
      listUnsubscribePost: true,
    });
    expect(res).toEqual({ status: 'accepted', providerMessageId: 'em_unsub_1' });
    const sent = JSON.parse(calls[0]!.body) as { headers?: Record<string, string> };
    expect(sent.headers).toMatchObject({
      'List-Unsubscribe': '<https://app.example.com/-/u/tok1>, <mailto:unsubscribe+tok2@in.example.com>',
      'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
    });
  });
});
