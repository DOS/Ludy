// SPDX-License-Identifier: AGPL-3.0-only
// Invariant security tests for read-only Vietnamese e-invoice pull transport and adapters (Wave 32-1, #13399).
// Self-contained: imports only vitest, code under test (@ludy/einvoice, @ludy/kernel-runtime, einvoice-pull-transport.ts),
// and Node stdlib. Verifies HTTPS port 443 allowlists, SSRF/DNS-rebinding/private-IP blocking, manual redirect refusal,
// timeout/byte caps, production fixture guard, credential AAD scope binding, and XXE XML rejection.
import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  EInvoicePullSecurityError,
  assertAllowedPullUrl,
  assertFixtureAllowed,
  createViettelSInvoicePullProvider,
  decryptPullCredential,
  encryptPullCredential,
} from '@ludy/einvoice';
import { EgressError, guardedRequest, type EgressOptions } from '@ludy/kernel-runtime';
import { createGuardedEInvoicePullTransport } from '../../src/einvoice-pull-transport.ts';

describe('e-invoice pull transport security invariants (Wave 32-1, #13399)', () => {
  it('configures guardedRequest with strict HTTPS port 443, exact host allowlist, zero redirects, and byte/timeout caps', async () => {
    let capturedOptions: EgressOptions | undefined;
    const transport = createGuardedEInvoicePullTransport('viettel_sinvoice', {
      requestImpl: async (url, _req, options) => {
        capturedOptions = options;
        return {
          url,
          status: 200,
          contentType: 'application/json',
          headers: { 'content-type': 'application/json' },
          body: Buffer.from('{"invoices":[]}'),
          truncated: false,
        };
      },
    });

    const res = await transport({
      method: 'POST',
      url: 'https://api-vinvoice.viettel.vn/services/einvoiceapplication/api/InvoiceAPI/InvoiceUtilsWS/getInvoices',
      headers: { accept: 'application/json' },
      body: '{}',
      redirect: 'manual',
      timeoutMs: 99_999,
      maxBytes: 99_999_999,
    });

    expect(res.status).toBe(200);
    expect(capturedOptions?.httpsOnly).toBe(true);
    expect(capturedOptions?.anyPort).toBe(false);
    expect(capturedOptions?.maxRedirects).toBe(0);
    expect(capturedOptions?.overLimit).toBe('fail');
    expect(capturedOptions?.timeoutMs).toBe(30_000);
    expect(capturedOptions?.maxBytes).toBe(2 * 1024 * 1024);
    expect(capturedOptions?.hostAllowed?.('api-vinvoice.viettel.vn')).toBe(true);
    expect(capturedOptions?.hostAllowed?.('evil.example')).toBe(false);
  });

  it('rejects plain HTTP, non-443 ports, IP literals, URL credentials, trailing dots, and lookalike suffixes', () => {
    const blockedUrls = [
      'http://api-vinvoice.viettel.vn/api',
      'https://api-vinvoice.viettel.vn:8443/api',
      'https://api-vinvoice.viettel.vn:8080/api',
      'https://127.0.0.1/api',
      'https://[::1]/api',
      'https://user:pass@api-vinvoice.viettel.vn/api',
      'https://api-vinvoice.viettel.vn./api',
      'https://api-vinvoice.viettel.vn.evil.example/api',
      'https://evil-api-vinvoice.viettel.vn/api',
    ];
    for (const url of blockedUrls) {
      expect(() => assertAllowedPullUrl('viettel_sinvoice', url), url).toThrowError(EInvoicePullSecurityError);
    }
    expect(assertAllowedPullUrl('viettel_sinvoice', 'https://api-vinvoice.viettel.vn:443/api').hostname).toBe(
      'api-vinvoice.viettel.vn',
    );
  });

  it('blocks private IP and mixed public/private DNS answers through real guardedRequest before connecting', async () => {
    const privateTransport = createGuardedEInvoicePullTransport('vnpt_invoice', {
      requestImpl: guardedRequest,
      resolve: async () => [{ address: '10.0.0.5', family: 4 }],
    });
    await expect(
      privateTransport({
        method: 'POST',
        url: 'https://api.vnpt-invoice.com.vn/api/v1/readonly/invoices',
        headers: {},
        body: '{}',
        redirect: 'manual',
        timeoutMs: 5_000,
        maxBytes: 65_536,
      }),
    ).rejects.toMatchObject({ name: 'EInvoicePullSecurityError', code: 'ssrf_blocked' });

    const metadataTransport = createGuardedEInvoicePullTransport('vnpt_invoice', {
      requestImpl: guardedRequest,
      resolve: async () => [
        { address: '93.184.216.34', family: 4 },
        { address: '169.254.169.254', family: 4 },
      ],
    });
    await expect(
      metadataTransport({
        method: 'POST',
        url: 'https://api.vnpt-invoice.com.vn/api/v1/readonly/invoices',
        headers: {},
        body: '{}',
        redirect: 'manual',
        timeoutMs: 5_000,
        maxBytes: 65_536,
      }),
    ).rejects.toMatchObject({ name: 'EInvoicePullSecurityError', code: 'ssrf_blocked' });
  });

  it('maps DNS rebinding, redirect, timeout, and size-limit EgressError codes safely', async () => {
    const cases: Array<[EgressError['code'], EInvoicePullSecurityError['code']]> = [
      ['blocked', 'ssrf_blocked'],
      ['invalid_url', 'ssrf_blocked'],
      ['dns', 'ssrf_blocked'],
      ['redirects', 'redirect_blocked'],
      ['timeout', 'timeout'],
      ['too_large', 'response_too_large'],
    ];
    for (const [egressCode, expectedCode] of cases) {
      const transport = createGuardedEInvoicePullTransport('vnpt_invoice', {
        requestImpl: async () => {
          throw new EgressError(egressCode, 'internal detail must not leak');
        },
      });
      await expect(
        transport({
          method: 'POST',
          url: 'https://api.vnpt-invoice.com.vn/api/v1/readonly/invoices',
          headers: {},
          body: '{}',
          redirect: 'manual',
          timeoutMs: 5_000,
          maxBytes: 65_536,
        }),
      ).rejects.toMatchObject({ name: 'EInvoicePullSecurityError', code: expectedCode });
    }
  });

  it('rejects 3xx redirect responses and non-allowlisted URLs before calling requestImpl', async () => {
    let called = false;
    const blockTransport = createGuardedEInvoicePullTransport('bkav_ehoadon', {
      requestImpl: async () => {
        called = true;
        throw new Error('should not be called');
      },
    });
    await expect(
      blockTransport({
        method: 'GET',
        url: 'https://ws.ehoadon.vn:8080/api',
        headers: {},
        body: null,
        redirect: 'manual',
        timeoutMs: 5_000,
        maxBytes: 65_536,
      }),
    ).rejects.toBeInstanceOf(EInvoicePullSecurityError);
    expect(called).toBe(false);

    for (const status of [301, 302, 307, 308]) {
      const redirectTransport = createGuardedEInvoicePullTransport('easyinvoice', {
        requestImpl: async (url) => ({
          url,
          status,
          contentType: null,
          body: Buffer.alloc(0),
          truncated: false,
        }),
      });
      await expect(
        redirectTransport({
          method: 'POST',
          url: 'https://api.easyinvoice.vn/api/readonly/invoices/list',
          headers: {},
          body: '{}',
          redirect: 'manual',
          timeoutMs: 5_000,
          maxBytes: 65_536,
        }),
      ).rejects.toMatchObject({ code: 'redirect_blocked' });
    }
  });

  it('enforces production fixture guard, tenant-bound credential AAD, and XXE XML refusal', async () => {
    expect(() => assertFixtureAllowed('fixture', true)).toThrowError(EInvoicePullSecurityError);

    const key = randomBytes(32);
    const scopeA = { orgId: 'org-a', legalEntityId: 'entity-1', provider: 'viettel_sinvoice' as const };
    const scopeB = { orgId: 'org-b', legalEntityId: 'entity-1', provider: 'viettel_sinvoice' as const };
    const envelope = encryptPullCredential(JSON.stringify({ accessToken: 'tok-secret' }), scopeA, key);
    expect(() => decryptPullCredential(envelope, scopeB, key)).toThrowError(EInvoicePullSecurityError);

    const xxeProvider = createViettelSInvoicePullProvider({
      transport: async () => ({
        status: 200,
        headers: { 'content-type': 'application/xml' },
        body: new TextEncoder().encode('<!DOCTYPE foo [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><HDon>&xxe;</HDon>'),
      }),
    });
    await expect(
      xxeProvider.fetchXml(
        { envelope, scope: scopeA, key },
        { providerRef: 'ref-1', sellerTaxCode: '9900000010' },
      ),
    ).rejects.toMatchObject({ code: 'xml_rejected' });
  });
});
