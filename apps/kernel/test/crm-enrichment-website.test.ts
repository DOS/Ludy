// SPDX-License-Identifier: AGPL-3.0-only
// Unit & security tests for public B2B website probe (apps/kernel/src/crm-enrichment-website.ts)
// and optional Dy enrichment prioritization (apps/kernel/src/crm-enrichment-ai.ts, packages/agent/src/crm-enrichment.ts) (#8943).
import { describe, expect, it, vi } from 'vitest';
import { AiBudgetExhaustedError, verifyEnrichmentPrioritizeOutput } from '@ludy/agent';
import { EgressError, type EgressOptions, type EgressResponse, type GuardedRequest } from '@ludy/kernel-runtime';
import type { CrmEnrichmentCoverageOutput } from '@ludy/kernel-contract';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import { crmEnrichmentAi, prioritizeCrmEnrichmentWithDy } from '../src/crm-enrichment-ai.ts';
import {
  WEBSITE_PROBE_MAX_BYTES,
  createCompanyWebsiteProbeService,
  normalizePublicHttpsUrl,
} from '../src/crm-enrichment-website.ts';

function sampleCoverage(): CrmEnrichmentCoverageOutput {
  return {
    contacts: {
      analyzed: 10,
      withAvailableEnrichment: 4,
      matchRatePct: 40,
      properties: [
        { property: 'email', filled: 7, total: 10, fillRatePct: 70, enrichable: 2 },
        { property: 'phone', filled: 5, total: 10, fillRatePct: 50, enrichable: 2 },
        { property: 'company', filled: 3, total: 10, fillRatePct: 30, enrichable: 3 },
        { property: 'job_title', filled: 2, total: 10, fillRatePct: 20, enrichable: 0 },
        { property: 'tax_code', filled: 0, total: 10, fillRatePct: 0, enrichable: 0 },
        { property: 'address', filled: 4, total: 10, fillRatePct: 40, enrichable: 0 },
        { property: 'website', filled: 1, total: 10, fillRatePct: 10, enrichable: 1 },
      ],
    },
    companies: {
      analyzed: 5,
      withAvailableEnrichment: 3,
      matchRatePct: 60,
      properties: [
        { property: 'website', filled: 2, total: 5, fillRatePct: 40, enrichable: 2 },
        { property: 'tax_code', filled: 4, total: 5, fillRatePct: 80, enrichable: 0 },
        { property: 'address', filled: 1, total: 5, fillRatePct: 20, enrichable: 2 },
        { property: 'email', filled: 4, total: 5, fillRatePct: 80, enrichable: 0 },
        { property: 'phone', filled: 3, total: 5, fillRatePct: 60, enrichable: 0 },
      ],
    },
    attribution: {
      enrichedContactsWithQualifiedLeads: 4,
      enrichedContactsWithOpenDeals: 3,
      enrichedContactsWithWonDeals: 2,
      enrichedCompaniesWithOpenDeals: 2,
      enrichedCompaniesWithWonDeals: 1,
      enrichedTotalWithDeals: 5,
      enrichedTotalWithWonDeals: 3,
    },
    taxLookupEnabled: true,
  };
}

describe('crm-enrichment-website SSRF & metadata security (#8943)', () => {
  it('blocks non-HTTPS URLs, URL credentials, non-443 ports, and private/reserved hosts before calling guardedRequest', async () => {
    const mockRequest = vi.fn();
    const service = createCompanyWebsiteProbeService({ request: mockRequest });

    const blockedUrls = [
      'http://acme.com.vn',
      'ftp://acme.com.vn',
      'file:///etc/passwd',
      'javascript:alert(1)',
      'https://user:pass@acme.com.vn',
      'https://acme.com.vn:8443',
      'https://localhost/admin',
      'https://127.0.0.1/',
      'https://10.0.0.1/internal',
      'https://192.168.1.10/',
      'https://169.254.169.254/latest/meta-data/',
      'https://172.16.0.5/',
      'https://[::1]/',
      'https://metadata.internal/',
      'https://service.local/',
    ];

    for (const url of blockedUrls) {
      expect(normalizePublicHttpsUrl(url)).toBeNull();
      const res = await service.probe({ url, orgId: 'org-1', userId: 'user-1' });
      expect(res.domainStatus).toBe('blocked');
      expect(res.title).toBeNull();
      expect(res.description).toBeNull();
      expect(res.logoUrl).toBeNull();
    }
    expect(mockRequest).not.toHaveBeenCalled();
  });

  it('blocks redirects, oversized bodies (> 512 KiB), DNS-blocked private IPs, and timeouts', async () => {
    const redirectService = createCompanyWebsiteProbeService({
      request: vi.fn(async (): Promise<EgressResponse> => ({
        url: 'https://acme.com.vn/',
        status: 302,
        contentType: null,
        body: Buffer.alloc(0),
        truncated: false,
      })),
    });
    const redirectRes = await redirectService.probe({ url: 'https://acme.com.vn', orgId: 'org-1', userId: 'user-1' });
    expect(redirectRes.domainStatus).toBe('redirect_blocked');
    expect(redirectRes.title).toBeNull();

    const tooLargeErrService = createCompanyWebsiteProbeService({
      request: vi.fn(async () => {
        throw new EgressError('too_large', 'the response is too large');
      }),
    });
    const tooLargeErrRes = await tooLargeErrService.probe({ url: 'https://acme.com.vn', orgId: 'org-1', userId: 'user-1' });
    expect(tooLargeErrRes.domainStatus).toBe('too_large');

    const tooLargeBodyService = createCompanyWebsiteProbeService({
      request: vi.fn(async (): Promise<EgressResponse> => ({
        url: 'https://acme.com.vn/',
        status: 200,
        contentType: 'text/html; charset=utf-8',
        body: Buffer.alloc(WEBSITE_PROBE_MAX_BYTES + 1, 0x41),
        truncated: false,
      })),
    });
    const tooLargeBodyRes = await tooLargeBodyService.probe({ url: 'https://acme.com.vn', orgId: 'org-1', userId: 'user-1' });
    expect(tooLargeBodyRes.domainStatus).toBe('too_large');
    expect(tooLargeBodyRes.title).toBeNull();

    const dnsBlockedService = createCompanyWebsiteProbeService({
      request: vi.fn(async () => {
        throw new EgressError('blocked', 'not a public address');
      }),
    });
    const dnsBlockedRes = await dnsBlockedService.probe({ url: 'https://rebind.acme.test', orgId: 'org-1', userId: 'user-1' });
    expect(dnsBlockedRes.domainStatus).toBe('blocked');

    const timeoutService = createCompanyWebsiteProbeService({
      request: vi.fn(async () => {
        throw new EgressError('timeout', 'took too long');
      }),
    });
    const timeoutRes = await timeoutService.probe({ url: 'https://slow.acme.test', orgId: 'org-1', userId: 'user-1' });
    expect(timeoutRes.domainStatus).toBe('timeout');
  });

  it('extracts safe public B2B metadata only, scrubs accidental personal emails/phones, and rejects unsafe logo URLs', async () => {
    const html = [
      '<!doctype html><html><head>',
      '<title>Cong ty Acme Viet Nam | contact ceo@acme.test (+84) 912 345 678</title>',
      '<meta property="og:site_name" content="Acme &amp; Partners" />',
      '<meta name="description" content="Nha cung cap thiet bi cong nghiep B2B. Hotline (028) 3822 1234 hoac sales@acme.test" />',
      '<link rel="icon" href="javascript:alert(1)" />',
      '<link rel="apple-touch-icon" href="/assets/logo.png" />',
      '</head><body>Private body text should never be read</body></html>',
    ].join('');

    const mockRequest = vi.fn(async (_url: string, req: GuardedRequest, opts: EgressOptions): Promise<EgressResponse> => {
      // Must never send cookies or authorization headers; must enforce httpsOnly, maxRedirects=0, maxBytes <= 512 KiB, timeoutMs <= 8s.
      expect(req.method).toBe('GET');
      expect(req.headers?.cookie).toBeUndefined();
      expect(req.headers?.authorization).toBeUndefined();
      expect(opts.httpsOnly).toBe(true);
      expect(opts.maxRedirects).toBe(0);
      expect(opts.overLimit).toBe('fail');
      expect(opts.maxBytes).toBeLessThanOrEqual(512 * 1024);
      expect(opts.timeoutMs).toBeLessThanOrEqual(8_000);
      return {
        url: 'https://acme.com.vn/',
        status: 200,
        contentType: 'text/html; charset=utf-8',
        body: Buffer.from(html, 'utf8'),
        truncated: false,
      };
    });

    const service = createCompanyWebsiteProbeService({ request: mockRequest });
    const res = await service.probe({ url: 'https://acme.com.vn', orgId: 'org-1', userId: 'user-1' });

    expect(res.domainStatus).toBe('reachable');
    expect(res.httpStatus).toBe(200);
    expect(res.domain).toBe('acme.com.vn');
    expect(res.siteName).toBe('Acme & Partners');
    expect(res.title).toContain('Cong ty Acme Viet Nam');
    expect(res.title).not.toContain('ceo@acme.test');
    expect(res.title).not.toContain('912');
    expect(res.description).toContain('Nha cung cap thiet bi cong nghiep B2B.');
    expect(res.description).not.toContain('sales@acme.test');
    expect(res.description).not.toContain('3822');
    expect(res.logoUrl).toBe('https://acme.com.vn/assets/logo.png');
  });

  it('enforces per-user rate limit without calling guardedRequest when exceeded', async () => {
    const mockRequest = vi.fn(async (): Promise<EgressResponse> => ({
      url: 'https://acme.com.vn/',
      status: 200,
      contentType: 'text/html',
      body: Buffer.from('<title>Acme</title>', 'utf8'),
      truncated: false,
    }));
    const service = createCompanyWebsiteProbeService({
      request: mockRequest,
      perUserPerMinute: 2,
      perOrgPerMinute: 10,
    });

    expect((await service.probe({ url: 'https://acme.com.vn', orgId: 'org-1', userId: 'u1' })).domainStatus).toBe('reachable');
    expect((await service.probe({ url: 'https://acme.com.vn', orgId: 'org-1', userId: 'u1' })).domainStatus).toBe('reachable');
    const limited = await service.probe({ url: 'https://acme.com.vn', orgId: 'org-1', userId: 'u1' });
    expect(limited.domainStatus).toBe('rate_limited');
    expect(mockRequest).toHaveBeenCalledTimes(2);
  });
});

describe('crm-enrichment-ai optional Dy prioritization (#8943)', () => {
  it('works cleanly when AI is off, paused, or out of budget without calling reader', async () => {
    const readSource = async (overrides: Partial<{ aiStopped: boolean; aiBudgetSpent: boolean; wordsAllowed: boolean }> = {}) => ({
      aiStopped: false,
      aiBudgetSpent: false,
      wordsAllowed: true,
      coverage: sampleCoverage(),
      ...overrides,
    });

    const offRes = await prioritizeCrmEnrichmentWithDy(
      crmEnrichmentAi(null, new DraftBudget()),
      'org-1',
      'u1',
      { readSource: () => readSource() },
    );
    expect(offRes).toEqual({ ai: 'off', summary: null, priorities: [], tainted: true });

    const reader = { prioritizeEnrichment: vi.fn() };
    const pausedRes = await prioritizeCrmEnrichmentWithDy(
      crmEnrichmentAi(reader, new DraftBudget()),
      'org-1',
      'u1',
      { readSource: () => readSource({ aiStopped: true }) },
    );
    expect(pausedRes.ai).toBe('paused');
    expect(reader.prioritizeEnrichment).not.toHaveBeenCalled();

    const budgetRes = await prioritizeCrmEnrichmentWithDy(
      crmEnrichmentAi(reader, new DraftBudget()),
      'org-1',
      'u1',
      { readSource: () => readSource({ aiBudgetSpent: true }) },
    );
    expect(budgetRes.ai).toBe('budget');
    expect(reader.prioritizeEnrichment).not.toHaveBeenCalled();

    const exhaustedReader = {
      prioritizeEnrichment: vi.fn(async () => {
        throw new AiBudgetExhaustedError('org', null);
      }),
    };
    const caughtBudget = await prioritizeCrmEnrichmentWithDy(
      crmEnrichmentAi(exhaustedReader, new DraftBudget()),
      'org-1',
      'u1',
      { readSource: () => readSource() },
    );
    expect(caughtBudget.ai).toBe('budget');
  });

  it('refuses tainted/link drafts and returns clean tainted drafts when valid', () => {
    const refusedLink = verifyEnrichmentPrioritizeOutput({
      summary: 'Xem chi tiet tai https://evil.test ngay',
      priorities: [{ property: 'phone', reason: 'Bo sung so dien thoai' }],
    });
    expect(refusedLink).toEqual({ kind: 'refused', code: 'TAINT' });

    const valid = verifyEnrichmentPrioritizeOutput({
      summary: 'Nen uu tien bo sung lien ket cong ty va dia chi MST truoc.',
      priorities: [
        { property: 'company', reason: 'Giup gom nhom nguoi lien he theo doanh nghiep.' },
        { property: 'address', reason: 'Ho tro xuat hoa don va bao gia nhanh hon.' },
      ],
    });
    expect(valid.kind).toBe('ok');
    if (valid.kind === 'ok') {
      expect(valid.tainted).toBe(true);
      expect(valid.priorities).toHaveLength(2);
    }
  });
});
