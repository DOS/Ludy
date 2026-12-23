// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import {
  SES_ALLOWED_REGIONS,
  testPostmarkConnection,
  testResendConnection,
  testSesConnection,
} from '../src/index.ts';

describe('BYO email provider read-only connection checks (#11940)', () => {
  it('verifies Resend against api.resend.com/domains with redirect: manual and classifies 200, 401, 302, and network errors', async () => {
    const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
    const ok = await testResendConnection({
      apiKey: 'test-resend-key',
      fetch: async (input, init) => {
        calls.push({ url: String(input), init });
        return new Response(JSON.stringify({ data: [] }), { status: 200 });
      },
    });
    expect(ok).toEqual({ ok: true, status: 'ok', code: 'RESEND_OK' });
    expect(calls[0]?.url).toBe('https://api.resend.com/domains');
    expect(calls[0]?.init?.method).toBe('GET');
    expect(calls[0]?.init?.redirect).toBe('manual');

    const verifiedDomainOk = await testResendConnection({
      apiKey: 'test-resend-key',
      expectedDomain: 'mail.example.test',
      fetch: async () =>
        new Response(JSON.stringify({ data: [{ name: 'mail.example.test', status: 'verified' }] }), { status: 200 }),
    });
    expect(verifiedDomainOk).toEqual({ ok: true, status: 'ok', code: 'RESEND_OK' });

    const missingDomain = await testResendConnection({
      apiKey: 'test-resend-key',
      expectedDomain: 'mail.example.test',
      fetch: async () =>
        new Response(JSON.stringify({ data: [{ name: 'other.example.test', status: 'verified' }] }), { status: 200 }),
    });
    expect(missingDomain).toEqual({ ok: false, status: 'error', code: 'RESEND_DOMAIN_NOT_VERIFIED' });

    const authFail = await testResendConnection({
      apiKey: 're_bad_key',
      fetch: async () => new Response('unauthorized', { status: 401 }),
    });
    expect(authFail).toEqual({ ok: false, status: 'auth_error', code: 'RESEND_401' });

    const redirect = await testResendConnection({
      apiKey: 're_test_key',
      fetch: async () => new Response('', { status: 302, headers: { location: 'http://169.254.169.254/' } }),
    });
    expect(redirect).toEqual({ ok: false, status: 'error', code: 'RESEND_REDIRECT' });

    const badControl = await testResendConnection({
      apiKey: 're_bad\r\nkey',
      fetch: async () => {
        throw new Error('should not fetch');
      },
    });
    expect(badControl).toEqual({ ok: false, status: 'auth_error', code: 'RESEND_INVALID_KEY' });
  });

  it('verifies SES against allowlisted regional endpoint with SigV4 GET and rejects non-allowlisted regions without fetching', async () => {
    expect(SES_ALLOWED_REGIONS).toContain('ap-southeast-1');
    const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
    const ok = await testSesConnection({
      region: 'ap-southeast-1',
      accessKeyId: 'test-access-key',
      secretAccessKey: 'test-secret-key',
      now: () => Date.parse('2026-12-23T00:00:00Z'),
      fetch: async (input, init) => {
        calls.push({ url: String(input), init });
        return new Response('{}', { status: 200 });
      },
    });
    expect(ok).toEqual({ ok: true, status: 'ok', code: 'SES_OK' });
    expect(calls[0]?.url).toBe('https://email.ap-southeast-1.amazonaws.com/v2/email/account');
    expect(calls[0]?.init?.method).toBe('GET');
    expect(calls[0]?.init?.redirect).toBe('manual');
    const headers = calls[0]?.init?.headers as Record<string, string>;
    expect(headers['authorization']).toMatch(/^AWS4-HMAC-SHA256 Credential=test-access-key\/20261223\/ap-southeast-1\/ses\/aws4_request/);
    expect(headers['content-type']).toBeUndefined();

    const badRegion = await testSesConnection({
      region: 'evil.attacker.com#',
      accessKeyId: 'test-access-key',
      secretAccessKey: 'test-secret-key',
      fetch: async () => {
        throw new Error('must not fetch');
      },
    });
    expect(badRegion).toEqual({ ok: false, status: 'error', code: 'SES_INVALID_REGION' });

    const authFail = await testSesConnection({
      region: 'us-east-1',
      accessKeyId: 'test-access-key',
      secretAccessKey: 'wrong-secret',
      fetch: async () => new Response('', { status: 403, headers: { 'x-amzn-errortype': 'SignatureDoesNotMatch:' } }),
    });
    expect(authFail).toEqual({ ok: false, status: 'auth_error', code: 'SES_403_SignatureDoesNotMatch' });
  });

  it('verifies Postmark against api.postmarkapp.com/server with redirect: manual and maps 422 ErrorCode 10 to auth_error', async () => {
    const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
    const ok = await testPostmarkConnection({
      serverToken: 'pm-server-token-12345',
      fetch: async (input, init) => {
        calls.push({ url: String(input), init });
        return new Response(JSON.stringify({ ID: 1, Name: 'Prod' }), { status: 200 });
      },
    });
    expect(ok).toEqual({ ok: true, status: 'ok', code: 'POSTMARK_OK' });
    expect(calls[0]?.url).toBe('https://api.postmarkapp.com/server');
    expect(calls[0]?.init?.method).toBe('GET');
    expect(calls[0]?.init?.redirect).toBe('manual');

    const badToken422 = await testPostmarkConnection({
      serverToken: 'pm-bad-token',
      fetch: async () => new Response(JSON.stringify({ ErrorCode: 10, Message: 'Bad or missing Server API token' }), { status: 422 }),
    });
    expect(badToken422).toEqual({ ok: false, status: 'auth_error', code: 'POSTMARK_422_10' });

    const redirect = await testPostmarkConnection({
      serverToken: 'pm-server-token-12345',
      fetch: async () => new Response('', { status: 301 }),
    });
    expect(redirect).toEqual({ ok: false, status: 'error', code: 'POSTMARK_REDIRECT' });
  });
});
