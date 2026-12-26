// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Target Base URL validation, expanded External Email API v1.2 snippet builders,
// and pure client-side Web Crypto HMAC-SHA256 webhook verification (#10874).
import { createHmac } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildEmailApiBatchCurlSnippet,
  buildEmailApiBatchPythonSnippet,
  buildEmailApiBatchTypeScriptSnippet,
  buildEmailApiContactsCurlSnippet,
  buildEmailApiContactsPythonSnippet,
  buildEmailApiContactsTypeScriptSnippet,
  buildEmailApiCurlSnippet,
  buildEmailApiDiscoveryCurlSnippet,
  buildEmailApiDiscoveryPythonSnippet,
  buildEmailApiDiscoveryTypeScriptSnippet,
  buildEmailApiMessageStatusCurlSnippet,
  buildEmailApiMessageStatusPythonSnippet,
  buildEmailApiMessageStatusTypeScriptSnippet,
  buildEmailApiOpenApiUrl,
  buildEmailApiPythonSnippet,
  buildEmailApiSuppressionsCurlSnippet,
  buildEmailApiSuppressionsPythonSnippet,
  buildEmailApiSuppressionsTypeScriptSnippet,
  buildEmailApiTypeScriptSnippet,
  buildPlaygroundSendPayload,
  buildWebhookHmacPythonSnippet,
  buildWebhookHmacVerifySnippet,
  buildWebhookHmacWebCryptoSnippet,
  resolveEmailApiOrigin,
  validateEmailApiBaseUrl,
} from '../src/lib/email-api-snippets.ts';
import {
  buildSampleEmailWebhookPayload,
  computeEmailWebhookHmacHex,
  constantTimeEqualHex,
  parseLudySignatureHeader,
  verifyEmailWebhookClientSide,
} from '../src/lib/email-webhook-verify.ts';

afterEach(() => {
  vi.restoreAllMocks();
});

describe('validateEmailApiBaseUrl (#10874)', () => {
  it('accepts https origins and local loopback http origins and strips trailing slashes', () => {
    expect(validateEmailApiBaseUrl('https://api.acme.example/')).toEqual({
      ok: true,
      origin: 'https://api.acme.example',
    });
    expect(validateEmailApiBaseUrl('https://selfhost.acme.example:8443///')).toEqual({
      ok: true,
      origin: 'https://selfhost.acme.example:8443',
    });
    expect(validateEmailApiBaseUrl('http://localhost:3001')).toEqual({
      ok: true,
      origin: 'http://localhost:3001',
    });
    expect(validateEmailApiBaseUrl('http://127.0.0.1:8080/')).toEqual({
      ok: true,
      origin: 'http://127.0.0.1:8080',
    });
    expect(validateEmailApiBaseUrl('http://[::1]:3001')).toEqual({
      ok: true,
      origin: 'http://[::1]:3001',
    });
  });

  it('rejects empty, malformed, insecure remote http, credentialed, and path-bearing URLs', () => {
    expect(validateEmailApiBaseUrl('   ')).toEqual({ ok: false, reason: 'empty' });
    expect(validateEmailApiBaseUrl('not-a-url')).toEqual({ ok: false, reason: 'invalid_url' });
    expect(validateEmailApiBaseUrl('http://api.acme.example')).toEqual({
      ok: false,
      reason: 'insecure_protocol',
    });
    expect(validateEmailApiBaseUrl('javascript:alert(1)')).toEqual({
      ok: false,
      reason: 'insecure_protocol',
    });
    expect(validateEmailApiBaseUrl('data:text/html,<h1>x</h1>')).toEqual({
      ok: false,
      reason: 'insecure_protocol',
    });
    expect(validateEmailApiBaseUrl('file:///etc/passwd')).toEqual({
      ok: false,
      reason: 'insecure_protocol',
    });
    expect(validateEmailApiBaseUrl('https://user:pass@api.acme.example')).toEqual({
      ok: false,
      reason: 'credentials_forbidden',
    });
    expect(validateEmailApiBaseUrl('https://api.acme.example/api/v1')).toEqual({
      ok: false,
      reason: 'path_not_allowed',
    });
    expect(validateEmailApiBaseUrl('https://api.acme.example?x=1')).toEqual({
      ok: false,
      reason: 'path_not_allowed',
    });
  });

  it('falls back safely when resolveEmailApiOrigin receives an invalid override', () => {
    expect(resolveEmailApiOrigin('http://insecure.acme.example')).toBe('https://api.example.com');
    expect(resolveEmailApiOrigin('https://mail.acme.example/')).toBe('https://mail.acme.example');
  });
});

describe('expanded Email API v1.2 snippet builders (#10874)', () => {
  const origin = 'https://mail-api.acme.example:8443';
  const payload = buildPlaygroundSendPayload({
    mode: 'template',
    to: 'buyer@example.com',
    templateSlug: 'order_receipt',
    variables: { order_id: 'ORD-77' },
  });

  it('generates cURL, TypeScript, and Python snippets across Send, Status, Discovery, Contacts, and Webhook HMAC with zero hardcoded domains or secrets', () => {
    const snippets = [
      buildEmailApiCurlSnippet({ origin, payload }),
      buildEmailApiTypeScriptSnippet({ origin, payload }),
      buildEmailApiPythonSnippet({ origin, payload }),
      buildEmailApiMessageStatusCurlSnippet(origin),
      buildEmailApiMessageStatusTypeScriptSnippet(origin),
      buildEmailApiMessageStatusPythonSnippet(origin),
      buildEmailApiDiscoveryCurlSnippet(origin),
      buildEmailApiDiscoveryTypeScriptSnippet(origin),
      buildEmailApiDiscoveryPythonSnippet(origin),
      buildEmailApiContactsCurlSnippet(origin),
      buildEmailApiContactsTypeScriptSnippet(origin),
      buildEmailApiContactsPythonSnippet(origin),
    ];

    for (const code of snippets) {
      expect(code).toContain(origin);
      expect(code).not.toMatch(/ludy\.(vn|so)/i);
      expect(code).not.toContain('ludy_ak_');
      expect(code).not.toContain('whsec_');
    }

    expect(buildEmailApiOpenApiUrl(origin)).toBe(`${origin}/api/email/openapi.json`);
    expect(snippets[2]).toContain('urllib.request.Request');
    expect(snippets[2]).toContain("os.environ['LUDY_API_KEY']");
    expect(snippets[2]).toContain('ensure_ascii=False');
    expect(snippets[11]).toContain('ensure_ascii=False');
    expect(snippets[3]).toContain('/api/v1/email/messages/<message_id>');
    expect(snippets[4]).toContain('/api/v1/email/messages/');
    expect(snippets[5]).toContain('/api/v1/email/messages/');
    expect(snippets[6]).toContain('/api/v1/email/templates');
    expect(snippets[6]).toContain('/api/v1/email/domains');
    expect(snippets[7]).toContain('/api/v1/email/templates');
    expect(snippets[7]).toContain('/api/v1/email/domains');
    expect(snippets[8]).toContain('/api/v1/email/templates');
    expect(snippets[8]).toContain('/api/v1/email/domains');

    for (const contactsSnippet of [snippets[9]!, snippets[10]!, snippets[11]!]) {
      expect(contactsSnippet).toContain('/api/v1/email/contacts/upsert');
      expect(contactsSnippet).toContain('/api/v1/email/subscriptions');
      expect(contactsSnippet).toContain('/api/v1/email/audiences/');
      expect(contactsSnippet).toContain('/api/v1/email/sequences/');
    }

    const nodeHmac = buildWebhookHmacVerifySnippet(origin);
    const webCryptoHmac = buildWebhookHmacWebCryptoSnippet(origin);
    const pythonHmac = buildWebhookHmacPythonSnippet(origin);
    expect(nodeHmac).toContain(origin);
    expect(nodeHmac).toContain('timingSafeEqual');
    expect(nodeHmac).not.toContain('whsec_');
    expect(nodeHmac).not.toMatch(/ludy\.(vn|so)/i);
    expect(webCryptoHmac).toContain(origin);
    expect(webCryptoHmac).toContain('crypto.subtle.importKey');
    expect(webCryptoHmac).toContain("signatureHeader.split(',')");
    expect(webCryptoHmac).not.toContain('whsec_');
    expect(pythonHmac).toContain(origin);
    expect(pythonHmac).toContain('hmac.compare_digest');
    expect(pythonHmac).toContain('timestamp.isascii()');
    expect(pythonHmac).toContain('len(candidate) != 64');
    expect(pythonHmac).toContain('LUDY_EMAIL_WEBHOOK_SECRET');
    expect(pythonHmac).not.toContain('whsec_');
  });

  it('generates v1.3 sendAt/tags payload, send-batch, cancel, and suppressions snippets with zero hardcoded domains or secrets (#11819)', () => {
    const v13Payload = buildPlaygroundSendPayload({
      mode: 'template',
      to: 'buyer@example.com',
      templateSlug: 'order_receipt',
      variables: { order_id: 'ORD-99' },
      sendAt: '2026-12-25T09:00:00.000Z',
      tags: [
        { name: 'service', value: 'billing' },
        { name: 'env', value: 'prod' },
      ],
    });
    expect(v13Payload['sendAt']).toBe('2026-12-25T09:00:00.000Z');
    expect(v13Payload['tags']).toEqual([
      { name: 'service', value: 'billing' },
      { name: 'env', value: 'prod' },
    ]);

    const v13Snippets = [
      buildEmailApiBatchCurlSnippet({ origin, payload: v13Payload }),
      buildEmailApiBatchTypeScriptSnippet({ origin, payload: v13Payload }),
      buildEmailApiBatchPythonSnippet({ origin, payload: v13Payload }),
      buildEmailApiMessageStatusCurlSnippet(origin),
      buildEmailApiMessageStatusTypeScriptSnippet(origin),
      buildEmailApiMessageStatusPythonSnippet(origin),
      buildEmailApiSuppressionsCurlSnippet(origin),
      buildEmailApiSuppressionsTypeScriptSnippet(origin),
      buildEmailApiSuppressionsPythonSnippet(origin),
    ];

    for (const code of v13Snippets) {
      expect(code).toContain(origin);
      expect(code).not.toMatch(/ludy\.(vn|so)/i);
      expect(code).not.toContain('ludy_ak_');
      expect(code).not.toContain('whsec_');
    }

    for (const batchCode of v13Snippets.slice(0, 3)) {
      expect(batchCode).toContain('/api/v1/email/send-batch');
      expect(batchCode).toContain('2026-12-25T09:00:00.000Z');
      expect(batchCode).toContain('billing');
    }
    for (const statusCode of v13Snippets.slice(3, 6)) {
      expect(statusCode).toContain('/cancel');
    }
    for (const suppressionsCode of v13Snippets.slice(6, 9)) {
      expect(suppressionsCode).toContain('/api/v1/email/suppressions');
    }
  });

  it('resolves active dual-domain runtime API origin for app.ludy.so -> api.ludy.so, app.ludy.vn -> api.ludy.vn, and self-hosted origins (#11196)', async () => {
    const prevWindow = globalThis.window;
    try {
      const cases = [
        {
          pageOrigin: 'https://app.ludy.so',
          viteApiUrl: 'https://api.ludy.vn',
          viteAliases: 'https://app.ludy.so=https://api.ludy.so',
          expectedApi: 'https://api.ludy.so',
        },
        {
          pageOrigin: 'https://app.ludy.vn',
          viteApiUrl: 'https://api.ludy.vn',
          viteAliases: 'https://app.ludy.so=https://api.ludy.so',
          expectedApi: 'https://api.ludy.vn',
        },
        {
          pageOrigin: 'https://mail.acme.example',
          viteApiUrl: '',
          viteAliases: '',
          expectedApi: 'https://mail.acme.example',
        },
      ] as const;

      for (const tc of cases) {
        vi.resetModules();
        vi.stubEnv('VITE_API_URL', tc.viteApiUrl);
        vi.stubEnv('VITE_API_URL_ALIASES', tc.viteAliases);
        Object.defineProperty(globalThis, 'window', {
          value: { location: { origin: tc.pageOrigin } },
          configurable: true,
        });
        const mod = await import('../src/lib/email-api-snippets.ts');
        const resolved = mod.resolveEmailApiOrigin();
        expect(resolved, tc.pageOrigin).toBe(tc.expectedApi);
        expect(mod.buildEmailApiOpenApiUrl(resolved), tc.pageOrigin).toBe(`${tc.expectedApi}/api/email/openapi.json`);
        expect(mod.buildEmailApiCurlSnippet({ origin: resolved, payload }), tc.pageOrigin).toContain(
          `${tc.expectedApi}/api/v1/email/send`,
        );
        expect(mod.buildEmailApiTypeScriptSnippet({ origin: resolved, payload }), tc.pageOrigin).toContain(
          `${tc.expectedApi}/api/v1/email/send`,
        );
        expect(mod.buildEmailApiPythonSnippet({ origin: resolved, payload }), tc.pageOrigin).toContain(
          `${tc.expectedApi}/api/v1/email/send`,
        );
        expect(mod.buildWebhookHmacVerifySnippet(resolved), tc.pageOrigin).toContain(tc.expectedApi);
        expect(mod.buildWebhookHmacPythonSnippet(resolved), tc.pageOrigin).toContain(tc.expectedApi);
      }
    } finally {
      vi.unstubAllEnvs();
      if (prevWindow === undefined) {
        Reflect.deleteProperty(globalThis, 'window');
      } else {
        Object.defineProperty(globalThis, 'window', { value: prevWindow, configurable: true });
      }
      vi.resetModules();
    }
  });
});

describe('client-side Web Crypto HMAC webhook verifier (#10874)', () => {
  const secret = 'local-test-signing-secret-alpha';
  const oldSecret = 'local-test-signing-secret-previous';
  const nowSeconds = 1_766_220_000;
  const rawBody = buildSampleEmailWebhookPayload(nowSeconds);

  function signNode(signingSecret: string, ts: string, body: string): string {
    return createHmac('sha256', signingSecret).update(`${ts}.${body}`).digest('hex');
  }

  it('computes the exact same HMAC-SHA256 hex digest as Node node:crypto with zero network calls', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const ts = String(nowSeconds);
    const webHex = await computeEmailWebhookHmacHex(secret, ts, rawBody);
    const nodeHex = signNode(secret, ts, rawBody);

    expect(webHex).toBe(nodeHex);
    expect(constantTimeEqualHex(webHex, nodeHex)).toBe(true);
    expect(constantTimeEqualHex(webHex, '0'.repeat(64))).toBe(false);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('validates single and dual-secret rotation headers (v1=...,v1=...) cleanly', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const ts = String(nowSeconds - 45);
    const currentHex = signNode(secret, ts, rawBody);
    const prevHex = signNode(oldSecret, ts, rawBody);

    const single = await verifyEmailWebhookClientSide({
      rawBody,
      timestamp: ts,
      signatureHeader: `v1=${currentHex}`,
      secret,
      nowSeconds,
    });
    expect(single).toEqual({
      valid: true,
      signatureMatch: true,
      timestampValid: true,
      status: 'valid',
      matchedIndex: 0,
      candidateCount: 1,
      skewSeconds: 45,
      toleranceSeconds: 300,
      expectedHex: currentHex,
      errorCode: null,
    });

    // Dual-secret header where our configured secret matches the 2nd (rotating previous) entry.
    const dual = await verifyEmailWebhookClientSide({
      rawBody,
      timestamp: ts,
      signatureHeader: `v1=${currentHex}, v1=${prevHex.toUpperCase()}`,
      secret: oldSecret,
      nowSeconds,
    });
    expect(dual.valid).toBe(true);
    expect(dual.signatureMatch).toBe(true);
    expect(dual.matchedIndex).toBe(1);
    expect(dual.candidateCount).toBe(2);
    expect(dual.expectedHex).toBe(prevHex);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('rejects tampered payloads, wrong secrets, and stale timestamps (>300s past or future)', async () => {
    const ts = String(nowSeconds);
    const validHex = signNode(secret, ts, rawBody);

    const tampered = await verifyEmailWebhookClientSide({
      rawBody: `${rawBody} `,
      timestamp: ts,
      signatureHeader: `v1=${validHex}`,
      secret,
      nowSeconds,
    });
    expect(tampered.valid).toBe(false);
    expect(tampered.signatureMatch).toBe(false);
    expect(tampered.status).toBe('invalid_signature');
    expect(tampered.expectedHex).not.toBe(validHex);

    const wrongSecret = await verifyEmailWebhookClientSide({
      rawBody,
      timestamp: ts,
      signatureHeader: `v1=${validHex}`,
      secret: 'different-secret',
      nowSeconds,
    });
    expect(wrongSecret.valid).toBe(false);
    expect(wrongSecret.signatureMatch).toBe(false);
    expect(wrongSecret.status).toBe('invalid_signature');

    const stalePastTs = String(nowSeconds - 301);
    const stalePastHex = signNode(secret, stalePastTs, rawBody);
    const stalePast = await verifyEmailWebhookClientSide({
      rawBody,
      timestamp: stalePastTs,
      signatureHeader: `v1=${stalePastHex}`,
      secret,
      nowSeconds,
    });
    expect(stalePast.valid).toBe(false);
    expect(stalePast.signatureMatch).toBe(true);
    expect(stalePast.timestampValid).toBe(false);
    expect(stalePast.skewSeconds).toBe(301);
    expect(stalePast.status).toBe('stale_timestamp');

    const staleFutureTs = String(nowSeconds + 305);
    const staleFutureHex = signNode(secret, staleFutureTs, rawBody);
    const staleFuture = await verifyEmailWebhookClientSide({
      rawBody,
      timestamp: staleFutureTs,
      signatureHeader: `v1=${staleFutureHex}`,
      secret,
      nowSeconds,
    });
    expect(staleFuture.valid).toBe(false);
    expect(staleFuture.signatureMatch).toBe(true);
    expect(staleFuture.timestampValid).toBe(false);
    expect(staleFuture.skewSeconds).toBe(-305);
    expect(staleFuture.status).toBe('stale_timestamp');
  });

  it('parses valid v1 signatures while ignoring malformed parts and reports clear input errors', async () => {
    expect(parseLudySignatureHeader(`v0=abc, v1=nothex, v1=${'A'.repeat(64)}`)).toEqual(['a'.repeat(64)]);

    const missingSecret = await verifyEmailWebhookClientSide({
      rawBody,
      timestamp: String(nowSeconds),
      signatureHeader: `v1=${'a'.repeat(64)}`,
      secret: '',
      nowSeconds,
    });
    expect(missingSecret.status).toBe('invalid_input');
    expect(missingSecret.errorCode).toBe('MISSING_SECRET');

    const badTs = await verifyEmailWebhookClientSide({
      rawBody,
      timestamp: '2026-12-20',
      signatureHeader: `v1=${'a'.repeat(64)}`,
      secret,
      nowSeconds,
    });
    expect(badTs.status).toBe('invalid_input');
    expect(badTs.errorCode).toBe('INVALID_TIMESTAMP');

    const noV1 = await verifyEmailWebhookClientSide({
      rawBody,
      timestamp: String(nowSeconds),
      signatureHeader: 'v2=deadbeef',
      secret,
      nowSeconds,
    });
    expect(noV1.status).toBe('invalid_input');
    expect(noV1.errorCode).toBe('NO_V1_SIGNATURES');
  });
});
