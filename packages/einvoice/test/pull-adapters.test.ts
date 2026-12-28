// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import {
  EINVOICE_PULL_HOST_ALLOWLISTS,
  EINVOICE_PULL_PROVIDERS,
  EInvoicePullSecurityError,
  applyLifecycleUpdate,
  assertAllowedPullUrl,
  assertFixtureAllowed,
  createBkavEInvoicePullProvider,
  createEInvoicePullProvider,
  createEasyInvoicePullProvider,
  createViettelSInvoicePullProvider,
  createVnptInvoicePullProvider,
  mapProviderLifecycleStatus,
  mapVietnameseLifecycleLabel,
  mergeLifecycleStatus,
  openPullCredential,
  sealPullCredential,
  sha256Hex,
  type EInvoicePullProviderId,
  type EInvoicePullRequest,
  type EInvoicePullTransport,
  type RetainedLifecycleRecord,
} from '../src/index.ts';

const SAMPLE_KEY = new Uint8Array(32).fill(7);
const SAMPLE_XML = '<?xml version="1.0" encoding="UTF-8"?><HDon><SHDon>0000001</SHDon></HDon>';
const SAMPLE_XML_MODIFIED = '<?xml version="1.0" encoding="UTF-8"?><HDon><SHDon>0000001</SHDon><Tampered>1</Tampered></HDon>';

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}) {
  return {
    status,
    headers: { 'content-type': 'application/json', ...headers },
    body: new TextEncoder().encode(JSON.stringify(body)),
  };
}

function credFor(provider: EInvoicePullProviderId): string {
  if (provider === 'vnpt_invoice') return JSON.stringify({ apiKey: 'secret-vnpt-key' });
  if (provider === 'bkav_ehoadon') return JSON.stringify({ partnerGuid: 'guid-1', partnerToken: 'tok-1' });
  return JSON.stringify({ accessToken: 'secret-access-token' });
}

describe('VN e-invoice read-only pull adapters (Wave 32-1, #13399)', () => {
  it('enforces read-only surface across all 4 providers', () => {
    const noop: EInvoicePullTransport = async () => jsonResponse({ items: [], invoices: [], list: [], Data: { Invoices: [] } });
    const providers = [
      createViettelSInvoicePullProvider({ transport: noop }),
      createVnptInvoicePullProvider({ transport: noop }),
      createBkavEInvoicePullProvider({ transport: noop }),
      createEasyInvoicePullProvider({ transport: noop }),
    ];
    expect(providers.map((p) => p.id)).toEqual([...EINVOICE_PULL_PROVIDERS]);
    for (const p of providers) {
      expect(p.readOnly).toBe(true);
      expect('issue' in p).toBe(false);
      expect('cancel' in p).toBe(false);
      expect('adjust' in p).toBe(false);
      expect('replace' in p).toBe(false);
    }
  });

  it('enforces strict HTTPS port 443 host allowlists against SSRF and lookalikes', () => {
    expect(assertAllowedPullUrl('viettel_sinvoice', 'https://api-vinvoice.viettel.vn/api').hostname).toBe('api-vinvoice.viettel.vn');
    expect(assertAllowedPullUrl('viettel_sinvoice', 'https://api-vinvoice.viettel.vn:443/api').hostname).toBe('api-vinvoice.viettel.vn');

    const badUrls = [
      'http://api-vinvoice.viettel.vn/api',
      'https://api-vinvoice.viettel.vn:8443/api',
      'https://user:pass@api-vinvoice.viettel.vn/api',
      'https://api-vinvoice.viettel.vn.evil.example/api',
      'https://evil.api-vinvoice.viettel.vn/api',
      'https://api-vinvoice.viettel.vn./api',
      'https://127.0.0.1/api',
      'https://169.254.169.254/latest/meta-data',
      'https://api.vnpt-invoice.com.vn/api',
    ];
    for (const url of badUrls) {
      expect(() => assertAllowedPullUrl('viettel_sinvoice', url)).toThrowError(EInvoicePullSecurityError);
    }
    expect(EINVOICE_PULL_HOST_ALLOWLISTS.easyinvoice).toContain('api.easyinvoice.vn');
  });

  it('refuses fixture mode in production', () => {
    expect(() => assertFixtureAllowed('fixture', true)).toThrowError(/production/i);
    expect(() =>
      createViettelSInvoicePullProvider({ mode: 'fixture', isProduction: true }),
    ).toThrowError(EInvoicePullSecurityError);
    expect(() => assertFixtureAllowed('fixture', false)).not.toThrow();
  });

  it('seals and opens tenant-scoped AES-256-GCM credentials and rejects cross-scope swaps', () => {
    const scopeA = { orgId: 'org-a', legalEntityId: 'entity-1', provider: 'viettel_sinvoice' as const };
    const env = sealPullCredential(credFor('viettel_sinvoice'), SAMPLE_KEY, scopeA);
    expect(openPullCredential(env, SAMPLE_KEY, scopeA)).toBe(credFor('viettel_sinvoice'));

    // Cross-org, cross-entity, and cross-provider swaps must fail decryption.
    expect(() => openPullCredential(env, SAMPLE_KEY, { ...scopeA, orgId: 'org-b' })).toThrowError(EInvoicePullSecurityError);
    expect(() => openPullCredential(env, SAMPLE_KEY, { ...scopeA, legalEntityId: 'entity-2' })).toThrowError(EInvoicePullSecurityError);
    expect(() => openPullCredential(env, SAMPLE_KEY, { ...scopeA, provider: 'vnpt_invoice' })).toThrowError(EInvoicePullSecurityError);

    // Wrong key or tampered ciphertext fails.
    expect(() => openPullCredential(env, new Uint8Array(32).fill(8), scopeA)).toThrowError(EInvoicePullSecurityError);
    const badTag = Buffer.from(env.tag, 'base64');
    badTag[0] = (badTag[0] ?? 0) ^ 0xff;
    expect(() => openPullCredential({ ...env, tag: badTag.toString('base64') }, SAMPLE_KEY, scopeA)).toThrowError(EInvoicePullSecurityError);
  });

  it('blocks 3xx redirects, enforces manual redirect flag, and never leaks credentials in errors', async () => {
    let seenRedirect: string | undefined;
    const redirectTransport: EInvoicePullTransport = async (req: EInvoicePullRequest) => {
      seenRedirect = req.redirect;
      return { status: 302, headers: { location: 'https://evil.example/steal' }, body: new Uint8Array(0) };
    };
    const provider = createViettelSInvoicePullProvider({ transport: redirectTransport });
    let caught: unknown;
    try {
      await provider.listInvoices(credFor('viettel_sinvoice'), { fromDate: '2026-12-01', toDate: '2026-12-28' });
    } catch (err) {
      caught = err;
    }
    expect(seenRedirect).toBe('manual');
    expect(caught).toBeInstanceOf(EInvoicePullSecurityError);
    expect((caught as EInvoicePullSecurityError).code).toBe('redirect_blocked');
    expect((caught as Error).message).not.toContain('secret-access-token');
  });

  it('pulls invoices with exact decimal amounts, validates XML, and rejects XXE payloads', async () => {
    const viettel = createEInvoicePullProvider('viettel_sinvoice', {
      transport: async (req) => {
        if (req.method === 'POST') {
          return jsonResponse({
            invoices: [
              {
                invoiceId: 'vt-1',
                supplierTaxCode: '9900000010-001',
                buyerTaxCode: '0301234567',
                templateCode: '1',
                invoiceSeri: 'C26TAA',
                invoiceNo: '0000012',
                issueDate: '2026-12-10',
                currency: 'VND',
                totalBeforeTax: '1000000.50',
                taxAmount: '80000.04',
                total: '1080000.54',
                invoiceStatus: 'Hóa đơn đã bị thay thế',
              },
            ],
            hasMore: false,
          });
        }
        return jsonResponse({ fileToBytes: Buffer.from(SAMPLE_XML, 'utf8').toString('base64') });
      },
    });

    const scope = { orgId: 'org-1', legalEntityId: 'ent-1', provider: 'viettel_sinvoice' as const };
    const envelope = sealPullCredential(credFor('viettel_sinvoice'), SAMPLE_KEY, scope);
    const list = await viettel.listInvoices(
      { envelope, key: SAMPLE_KEY, scope },
      { fromDate: '2026-12-01', toDate: '2026-12-31' },
    );
    expect(list.items).toHaveLength(1);
    expect(list.items[0]?.sellerTaxCode).toBe('9900000010-001');
    expect(list.items[0]?.total).toBe('1080000.54');
    expect(list.items[0]?.status).toBe('replaced');

    const xml = await viettel.fetchXml(
      { envelope, key: SAMPLE_KEY, scope },
      { providerRef: 'vt-1', sellerTaxCode: '9900000010-001', number: '0000012' },
    );
    expect(xml.sha256).toBe(sha256Hex(new TextEncoder().encode(SAMPLE_XML)));

    const xxeProvider = createVnptInvoicePullProvider({
      transport: async () => ({
        status: 200,
        headers: { 'content-type': 'application/xml' },
        body: new TextEncoder().encode('<!DOCTYPE foo [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><HDon>&xxe;</HDon>'),
      }),
    });
    await expect(
      xxeProvider.fetchXml(credFor('vnpt_invoice'), { providerRef: 'fkey-1', sellerTaxCode: '9900000010' }),
    ).rejects.toMatchObject({ code: 'xml_rejected' });
  });

  it('rejects repeated pagination cursors and caps pagination bounds', async () => {
    const provider = createEasyInvoicePullProvider({
      transport: async () => jsonResponse({ Data: { Invoices: [], NextCursor: 'same-cursor', HasMore: true } }),
    });
    await expect(
      provider.listInvoices(credFor('easyinvoice'), { fromDate: '2026-12-01', toDate: '2026-12-31', maxPages: 5 }),
    ).rejects.toMatchObject({ code: 'pagination_exceeded' });
  });

  it('rejects JS number amounts and missing totals, and rejects error payloads missing list arrays', async () => {
    const floatProvider = createBkavEInvoicePullProvider({
      transport: async () =>
        jsonResponse({
          list: [
            {
              invoiceGuid: 'bk-1',
              sellerTaxCode: '9900000010',
              invoiceSerial: 'C26TBK',
              invoiceNo: '1',
              invoiceDate: '2026-12-10',
              subtotal: 4503599627370496,
              vatAmount: '10',
              total: '4503599627370506',
              status: '1',
            },
          ],
          hasMore: false,
        }),
    });
    await expect(
      floatProvider.listInvoices(credFor('bkav_ehoadon'), { fromDate: '2026-12-01', toDate: '2026-12-31' }),
    ).rejects.toMatchObject({ code: 'invalid_amount' });

    const missingTotalProvider = createVnptInvoicePullProvider({
      transport: async () =>
        jsonResponse({
          items: [
            {
              fkey: 'vn-1',
              sellerTaxCode: '9900000010',
              serial: 'C26TVN',
              no: '1',
              arisingDate: '2026-12-10',
              subtotal: '100',
              vatAmount: '10',
              status: '1',
            },
          ],
          hasMore: false,
        }),
    });
    await expect(
      missingTotalProvider.listInvoices(credFor('vnpt_invoice'), { fromDate: '2026-12-01', toDate: '2026-12-31' }),
    ).rejects.toMatchObject({ code: 'invalid_amount' });

    const badShapeProvider = createViettelSInvoicePullProvider({
      transport: async () => jsonResponse({ success: false, errorCode: 'ERR_AUTH' }),
    });
    await expect(
      badShapeProvider.listInvoices(credFor('viettel_sinvoice'), { fromDate: '2026-12-01', toDate: '2026-12-31' }),
    ).rejects.toMatchObject({ code: 'unavailable' });

    const oversizedPageProvider = createEasyInvoicePullProvider({
      transport: async () =>
        jsonResponse({
          Data: {
            Invoices: [
              { Ikey: '1', ComTaxCode: '9900000010', Serial: 'C26TEI', No: '1', ArisingDate: '2026-12-10', Total: '100', VATAmount: '10', Amount: '110', Status: '1' },
              { Ikey: '2', ComTaxCode: '9900000010', Serial: 'C26TEI', No: '2', ArisingDate: '2026-12-10', Total: '100', VATAmount: '10', Amount: '110', Status: '1' },
            ],
            HasMore: false,
          },
        }),
    });
    const oversized = await oversizedPageProvider.listInvoices(credFor('easyinvoice'), {
      fromDate: '2026-12-01',
      toDate: '2026-12-31',
      pageSize: 1,
    });
    expect(oversized.items).toHaveLength(1);
    expect(oversized.truncated).toBe(true);
  });

  it('handles Viettel numeric-string totalRows and breaks early on empty items array', async () => {
    let calls = 0;
    const viettel = createViettelSInvoicePullProvider({
      transport: async () => {
        calls += 1;
        if (calls === 1) {
          return jsonResponse({
            invoices: [
              {
                invoiceId: 'vt-1',
                supplierTaxCode: '9900000010',
                templateCode: '1',
                invoiceSeri: 'C26TAA',
                invoiceNo: '1',
                issueDate: '2026-12-10',
                totalBeforeTax: '1000',
                taxAmount: '100',
                total: '1100',
                invoiceStatus: '1',
              },
            ],
            totalRows: '5',
          });
        }
        return jsonResponse({
          invoices: [],
          totalRows: '5',
          hasMore: true,
        });
      },
    });
    const res = await viettel.listInvoices(credFor('viettel_sinvoice'), {
      fromDate: '2026-12-01',
      toDate: '2026-12-31',
      pageSize: 1,
      maxPages: 10,
    });
    expect(calls).toBe(2);
    expect(res.pagesFetched).toBe(2);
    expect(res.items).toHaveLength(1);
    expect(res.truncated).toBe(false);
  });

  it('rejects HTML/truncated XML, preserves raw BOM and trailing newline bytes, and rejects baseUrl with query/path', async () => {
    expect(() =>
      createViettelSInvoicePullProvider({
        baseUrl: 'https://api-vinvoice.viettel.vn/api?foo=bar',
        transport: async () => jsonResponse({ invoices: [] }),
      }),
    ).toThrowError(EInvoicePullSecurityError);

    const htmlProvider = createVnptInvoicePullProvider({
      transport: async () => ({
        status: 200,
        headers: { 'content-type': 'text/html' },
        body: new TextEncoder().encode('<html><body>Login</body></html>'),
      }),
    });
    await expect(
      htmlProvider.fetchXml(credFor('vnpt_invoice'), { providerRef: 'f-1', sellerTaxCode: '9900000010' }),
    ).rejects.toMatchObject({ code: 'xml_rejected' });

    const truncatedProvider = createVnptInvoicePullProvider({
      transport: async () => ({
        status: 200,
        headers: { 'content-type': 'application/xml' },
        body: new TextEncoder().encode('<HDon><SHDon>1</SHDon>'),
      }),
    });
    await expect(
      truncatedProvider.fetchXml(credFor('vnpt_invoice'), { providerRef: 'f-1', sellerTaxCode: '9900000010' }),
    ).rejects.toMatchObject({ code: 'xml_rejected' });

    const rawWithBom = `\uFEFF${SAMPLE_XML}\n`;
    const bomProvider = createVnptInvoicePullProvider({
      transport: async () => jsonResponse({ xml: rawWithBom }),
    });
    const xmlRes = await bomProvider.fetchXml(credFor('vnpt_invoice'), { providerRef: 'f-1', sellerTaxCode: '9900000010' });
    expect(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(xmlRes.xmlBytes)).toBe(rawWithBom);
  });

  it('maps Vietnamese labels safely without applying Viettel numeric codes and ignores negated cancellation phrases', () => {
    expect(mapVietnameseLifecycleLabel('Chưa hủy')).toBe('active');
    expect(mapVietnameseLifecycleLabel('Không bị hủy')).toBe('active');
    expect(mapVietnameseLifecycleLabel('0')).toBe('active');
    expect(mapVietnameseLifecycleLabel('Hóa đơn đã bị hủy')).toBe('cancelled');
  });

  it('maps provider statuses and updates lifecycle monotonically without overwriting retained XML', () => {
    expect(mapProviderLifecycleStatus('viettel_sinvoice', 'Hóa đơn đã bị hủy')).toBe('cancelled');
    expect(mapProviderLifecycleStatus('vnpt_invoice', 'Hóa đơn đã bị thay thế')).toBe('replaced');
    expect(mapProviderLifecycleStatus('bkav_ehoadon', 'Hóa đơn đã bị điều chỉnh')).toBe('adjusted_original');
    expect(mapProviderLifecycleStatus('easyinvoice', 'Hóa đơn điều chỉnh')).toBe('adjusted');
    expect(mapProviderLifecycleStatus('viettel_sinvoice', '1')).toBe('active');

    expect(mergeLifecycleStatus('cancelled', 'active')).toBe('cancelled');
    expect(mergeLifecycleStatus('replaced', 'adjusted')).toBe('replaced');
    expect(mergeLifecycleStatus('active', 'adjusted_original')).toBe('adjusted_original');
    expect(mergeLifecycleStatus('adjusted_original', 'adjusted')).toBe('adjusted');
    expect(mergeLifecycleStatus('adjusted', 'replaced')).toBe('replaced');

    const initialBytes = new TextEncoder().encode(SAMPLE_XML);
    const created = applyLifecycleUpdate(null, {
      provider: 'viettel_sinvoice',
      providerRef: 'vt-1',
      sellerTaxCode: '9900000010',
      templateNo: '1',
      symbol: 'C26TAA',
      number: '0000001',
      issueDate: '2026-12-01',
      currency: 'VND',
      subtotal: '1000000',
      vatAmount: '80000',
      total: '1080000',
      status: 'active',
      rawStatus: '1',
      rawXmlBytes: initialBytes,
      updatedAt: '2026-12-01T00:00:00Z',
    });
    expect(created.xmlStored).toBe(true);
    const retained: RetainedLifecycleRecord = created.record;

    // Upgrade status to cancelled while trying to supply different XML bytes: XML must remain untouched.
    const cancelled = applyLifecycleUpdate(retained, {
      ...retained,
      status: 'cancelled',
      rawStatus: 'Hóa đơn đã bị hủy',
      rawXmlBytes: new TextEncoder().encode(SAMPLE_XML_MODIFIED),
      updatedAt: '2026-12-02T00:00:00Z',
    });
    expect(cancelled.statusChanged).toBe(true);
    expect(cancelled.xmlPreserved).toBe(true);
    expect(cancelled.record.status).toBe('cancelled');
    expect(cancelled.record.rawXmlSha256).toBe(sha256Hex(initialBytes));
    expect(new TextDecoder().decode(cancelled.record.rawXmlBytes!)).toBe(SAMPLE_XML);

    // Attempt to downgrade cancelled back to active: must be ignored.
    const downgraded = applyLifecycleUpdate(cancelled.record, {
      ...cancelled.record,
      status: 'active',
      rawStatus: '1',
      updatedAt: '2026-12-03T00:00:00Z',
    });
    expect(downgraded.statusChanged).toBe(false);
    expect(downgraded.downgradedIgnored).toBe(true);
    expect(downgraded.record.status).toBe('cancelled');
  });
});
