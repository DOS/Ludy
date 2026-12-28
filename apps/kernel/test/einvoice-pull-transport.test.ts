// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import { EInvoicePullSecurityError } from '@ludy/einvoice';
import { EgressError, type EgressOptions } from '@ludy/kernel-runtime';
import { createGuardedEInvoicePullTransport } from '../src/einvoice-pull-transport.ts';

describe('createGuardedEInvoicePullTransport (Wave 32-1, #13399)', () => {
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

  it('blocks DNS rebinding / private IP egress errors as ssrf_blocked', async () => {
    const transport = createGuardedEInvoicePullTransport('vnpt_invoice', {
      requestImpl: async () => {
        throw new EgressError('blocked', 'not a public address');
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
    ).rejects.toMatchObject({ name: 'EInvoicePullSecurityError', code: 'ssrf_blocked' });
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

    const redirectTransport = createGuardedEInvoicePullTransport('easyinvoice', {
      requestImpl: async (url) => ({
        url,
        status: 307,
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
  });
});
