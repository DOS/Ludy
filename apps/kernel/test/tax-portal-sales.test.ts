// SPDX-License-Identifier: AGPL-3.0-only
// Direct GDT CQT outbound ("bán ra") sales invoice client tests (Wave 66d, #7956).
// Verifies JSON-only parsing (numbers preserved as text), sold/sco-sold query routing,
// pagination bounds, step deadline handling, and strict human-in-the-loop SVG CAPTCHA.
import { describe, expect, it } from 'vitest';
import { EgressError, type EgressOptions, type EgressResponse, type GuardedRequest } from '@ludy/kernel-runtime';
import { checkPortalList, normalizePortalInvoices } from '@ludy/mod-finance';
import { TaxPortalError, createTaxPortalClient } from '../src/tax-portal.ts';

const SELLER = '0309876546';
const BUYER = '0101234564';
const noWait = async () => {};

function jsonResponse(body: string, status = 200, url = 'http://127.0.0.1:30000/api'): EgressResponse {
  return { status, url, contentType: 'application/json', body: Buffer.from(body, 'utf8'), truncated: false };
}

describe('tax portal salesInvoices client', () => {
  it('fetches sold_5, sold_6, sold_8, and sco_sold JSON endpoints keeping amounts as text', async () => {
    const requestedUrls: string[] = [];
    const request = async (url: string, req: GuardedRequest, _options: EgressOptions): Promise<EgressResponse> => {
      requestedUrls.push(url);
      expect(req.headers?.['authorization']).toBe('Bearer test.token.1234567890');
      if (url.includes('/query/invoices/sold') && url.includes('ttxly==5')) {
        return jsonResponse(
          '{"datas":[{"nbmst":"0309876546","nbten":"CONG TY BAN","nmmst":"0101234564","nmten":"CONG TY MUA","khmshdon":"1","khhdon":"C26TAA","shdon":"101","tdlap":"2026-09-10T00:00:00","dvtte":"VND","tgtcthue":1000000000000.5,"tgtthue":100000000000.05,"tgtttbso":1100000000000.55,"tthai":"1"}],"total":1}',
        );
      }
      if (url.includes('/sco-query/invoices/sold')) {
        return jsonResponse(
          '{"datas":[{"nbmst":"0309876546","nbten":"CONG TY BAN","nmmst":"0101234564","nmten":"CONG TY MUA","khmshdon":"1","khhdon":"C26MTT","shdon":"202","tdlap":"2026-09-12T00:00:00","dvtte":"VND","tgtcthue":500000,"tgtthue":40000,"tgtttbso":540000,"tthai":"1"}],"total":1}',
        );
      }
      return jsonResponse('{"datas":[],"total":0}');
    };

    const client = createTaxPortalClient({ baseUrl: 'http://127.0.0.1:30000/api', gapMs: 0, sleep: noWait, request });
    const answers = await client.salesInvoices('test.token.1234567890', '2026-09-01', '2026-09-30');

    expect(answers.map((a) => [a.query, a.rows.length])).toEqual([
      ['sold_5', 1],
      ['sold_6', 0],
      ['sold_8', 0],
      ['sco_sold', 1],
    ]);
    expect(requestedUrls.some((u) => u.includes('/query/invoices/sold') && u.includes('ttxly==5'))).toBe(true);
    expect(requestedUrls.some((u) => u.includes('/query/invoices/sold') && u.includes('ttxly==6'))).toBe(true);
    expect(requestedUrls.some((u) => u.includes('/query/invoices/sold') && u.includes('ttxly==8'))).toBe(true);
    expect(requestedUrls.some((u) => u.includes('/sco-query/invoices/sold'))).toBe(true);

    // Exact decimal text preserved without float precision loss.
    expect((answers[0]?.rows[0] as { tgtttbso: unknown } | undefined)?.tgtttbso).toBe('1100000000000.55');

    // Feeds normalizePortalInvoices and checkPortalList(..., 'sale') cleanly.
    const normalized = normalizePortalInvoices(answers, { from: '2026-09-01', to: '2026-09-30' });
    expect([...normalized.withXml]).toEqual([1]);
    const checked = checkPortalList(normalized.list, SELLER, 'sale');
    expect(checked.ok).toBe(true);
    if (checked.ok) {
      expect(checked.rows).toHaveLength(2);
      expect(checked.rows[0]?.buyerTaxCode).toBe(BUYER);
      expect(checked.rows[0]?.total).toBe('1100000000000.55');
    }
  });

  it('enforces pagination, maxPages, step deadline, and block/rate-limit stops on salesInvoices', async () => {
    const rateLimited = createTaxPortalClient({
      baseUrl: 'http://127.0.0.1:30000/api',
      gapMs: 0,
      sleep: noWait,
      request: async () => jsonResponse('{}', 429),
    });
    await expect(rateLimited.salesInvoices('tok.1234567890123456', '2026-09-01', '2026-09-30')).rejects.toMatchObject({ kind: 'RATE_LIMITED' });

    const htmlBlocked = createTaxPortalClient({
      baseUrl: 'http://127.0.0.1:30000/api',
      gapMs: 0,
      sleep: noWait,
      request: async (url) => ({ status: 200, url, contentType: 'text/html', body: Buffer.from('<html>Request Rejected</html>', 'utf8'), truncated: false }),
    });
    await expect(htmlBlocked.salesInvoices('tok.1234567890123456', '2026-09-01', '2026-09-30')).rejects.toMatchObject({ kind: 'BLOCKED' });

    const tooManyPages = createTaxPortalClient({
      baseUrl: 'http://127.0.0.1:30000/api',
      gapMs: 0,
      sleep: noWait,
      pageSize: 1,
      maxPages: 1,
      request: async () => jsonResponse('{"datas":[{"shdon":"1"}],"total":5}'),
    });
    await expect(tooManyPages.salesInvoices('tok.1234567890123456', '2026-09-01', '2026-09-30')).rejects.toMatchObject({ kind: 'TOO_LARGE' });

    const timedOut = createTaxPortalClient({
      baseUrl: 'http://127.0.0.1:30000/api',
      gapMs: 0,
      sleep: noWait,
      now: () => 1_000,
      request: async () => {
        throw new EgressError('timeout', 'timed out');
      },
    });
    await expect(timedOut.salesInvoices('tok.1234567890123456', '2026-09-01', '2026-09-30', { deadline: 1_500 })).rejects.toMatchObject({ kind: 'TOO_SLOW' });
  });

  it('preserves strict human-solved SVG CAPTCHA without any bypass or non-SVG acceptance', async () => {
    const svgClient = createTaxPortalClient({
      baseUrl: 'http://127.0.0.1:30000/api',
      gapMs: 0,
      sleep: noWait,
      request: async () => jsonResponse('{"key":"cap_123","content":"<svg xmlns=\\"http://www.w3.org/2000/svg\\"></svg>"}'),
    });
    const cap = await svgClient.captcha();
    expect(cap.key).toBe('cap_123');
    expect(cap.svg.startsWith('<svg')).toBe(true);

    const badCaptchaClient = createTaxPortalClient({
      baseUrl: 'http://127.0.0.1:30000/api',
      gapMs: 0,
      sleep: noWait,
      request: async () => jsonResponse('{"key":"cap_123","content":"<div>not svg</div>"}'),
    });
    await expect(badCaptchaClient.captcha()).rejects.toThrow(TaxPortalError);
  });
});
