// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for bounded out-of-transaction MX hygiene checks, tax_lookup = off / HKD guards,
// and Dy follow-up draft generation for E1/E2 shields (#9083).
import { describe, expect, it, vi } from 'vitest';
import { InboxReader, type CrmFollowupGenerator } from '@ludy/agent';
import { TaxLookupLimiter, type PartyTaxLookupOptions } from '@ludy/kernel';
import type { Runtime, UserActor } from '@ludy/kernel-runtime';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import { crmFollowupAi, draftCrmFollowup } from '../src/crm-followup-ai.ts';
import { createMxHealthChecker, normalizePublicMxDomain } from '../src/crm-enrichment-mx.ts';
import { runContactHygiene, runCrmHygieneSummary } from '../src/crm-enrichment-preview.ts';

const ORG_ID = '00000000-0000-4000-8000-0000000000a1';
const USER_ID = '00000000-0000-4000-8000-0000000000u1';
const PARTY_ID = '00000000-0000-4000-8000-0000000000p1';
const CACHE_ID = '00000000-0000-4000-8000-0000000000c1';
const actor: UserActor = { type: 'user', userId: USER_ID, aal: 'aal2', mfaAt: 1 };

describe('CRM email MX hygiene checker (#9083)', () => {
  it('blocks private/internal/invalid domains without querying DNS', async () => {
    const resolveMx = vi.fn(async () => [{ exchange: 'mx.example.vn', priority: 10 }]);
    const checker = createMxHealthChecker({ resolveMx });

    expect(normalizePublicMxDomain('localhost')).toBeNull();
    expect(normalizePublicMxDomain('mail.internal')).toBeNull();
    expect(normalizePublicMxDomain('127.0.0.1')).toBeNull();
    expect(normalizePublicMxDomain('[::1]')).toBeNull();

    for (const bad of ['localhost', 'svc.internal', '192.168.1.5', '127.0.0.1', 'foo.local', 'no_mx.invalid', '']) {
      expect(await checker.checkDomain(bad, { orgId: ORG_ID, userId: USER_ID })).toBe('invalid_domain');
    }
    expect(resolveMx).not.toHaveBeenCalled();
  });

  it('classifies valid, no_mx, and resolver failures cleanly with short domain caching', async () => {
    const resolveMx = vi.fn(async (domain: string) => {
      if (domain === 'good-company.vn') return [{ exchange: 'mail.good-company.vn', priority: 10 }];
      if (domain === 'typo-domain.vn') {
        const err = new Error('NXDOMAIN');
        (err as { code?: string }).code = 'NXDOMAIN';
        throw err;
      }
      throw new Error('SERVFAIL');
    });
    const checker = createMxHealthChecker({ resolveMx, timeoutMs: 200 });

    expect(await checker.checkDomain('good-company.vn', { orgId: ORG_ID, userId: USER_ID })).toBe('valid');
    expect(await checker.checkDomain('GOOD-COMPANY.VN', { orgId: ORG_ID, userId: USER_ID })).toBe('valid');
    expect(resolveMx).toHaveBeenCalledTimes(1);

    expect(await checker.checkDomain('typo-domain.vn', { orgId: ORG_ID, userId: USER_ID })).toBe('no_mx');
    expect(await checker.checkDomain('flaky-dns.vn', { orgId: ORG_ID, userId: USER_ID })).toBe('unavailable');
  });

  it('enforces bounded timeout, RFC 7505 null MX, and per-user/org rate limits', async () => {
    const stallingResolve = vi.fn(() => new Promise<Array<{ exchange: string; priority: number }>>(() => undefined));
    const timeoutChecker = createMxHealthChecker({ resolveMx: stallingResolve, timeoutMs: 25 });
    expect(await timeoutChecker.checkDomain('slow-domain.vn', { orgId: ORG_ID, userId: USER_ID })).toBe('unavailable');

    const nullMxResolve = vi.fn(async () => [{ exchange: '.', priority: 0 }]);
    const nullMxChecker = createMxHealthChecker({ resolveMx: nullMxResolve });
    expect(await nullMxChecker.checkDomain('null-mx.vn', { orgId: ORG_ID, userId: USER_ID })).toBe('no_mx');

    const limitedResolve = vi.fn(async () => [{ exchange: 'mx.acme.vn', priority: 10 }]);
    const limitedChecker = createMxHealthChecker({
      resolveMx: limitedResolve,
      perUserPerMinute: 1,
      perOrgPerMinute: 5,
    });
    expect(await limitedChecker.checkDomain('first.vn', { orgId: ORG_ID, userId: USER_ID })).toBe('valid');
    expect(await limitedChecker.checkDomain('second.vn', { orgId: ORG_ID, userId: USER_ID })).toBe('unavailable');
    expect(limitedResolve).toHaveBeenCalledTimes(1);
  });
});

describe('CRM hygiene out-of-transaction orchestration (#9083)', () => {
  it('runs DB hygiene first, then optional MX outside transaction', async () => {
    const callOrder: string[] = [];
    const fakeRuntime = {
      query: vi.fn(async () => {
        callOrder.push('db');
        return {
          partyId: PARTY_ID,
          partyVersion: 2,
          emailRisk: null,
          mstRisk: null,
          checkedEmail: 'sales@no-mx-domain.example',
          domainToCheck: 'no-mx-domain.example',
          taxLookupEnabled: false,
        };
      }),
    } as unknown as Runtime;

    const checker = createMxHealthChecker({
      resolveMx: async () => {
        callOrder.push('mx');
        const err = new Error('ENOTFOUND');
        (err as { code?: string }).code = 'ENOTFOUND';
        throw err;
      },
    });

    const out = await runContactHygiene({
      runtime: fakeRuntime,
      mxChecker: checker,
      orgId: ORG_ID,
      actor,
      input: { partyId: PARTY_ID, checkMx: true },
      taxProviderActive: false,
    });

    expect(callOrder).toEqual(['db', 'mx']);
    expect(out.mxStatus).toBe('no_mx');
    expect(out.checkedEmail).toBe('sales@no-mx-domain.example');
    expect(out.taxLookupEnabled).toBe(false);
  });

  it('keeps tax_lookup = off silent with zero outbound provider calls', async () => {
    const lookup = vi.fn();
    const adapter: PartyTaxLookupOptions = {
      provider: { id: 'casso', lookup },
      limiter: new TaxLookupLimiter(),
    };
    const fakeRuntime = {
      query: vi.fn(async () => ({
        bouncedEmails: [],
        mstRisks: [],
        summary: { bouncedCount: 0, mstRiskCount: 0, mstAddressDriftCount: 0, impactedOpenDeals: 0 },
        taxLookupEnabled: false,
        taxLookupApplied: false,
        taxLookupStopReason: null,
        uncachedTaxLookupParties: [
          {
            partyId: PARTY_ID,
            partyName: 'Test Co',
            partyVersion: 1,
            taxCode: '0301112223',
            storedAddress: 'Old addr',
            isHumanVerified: false,
          },
        ],
      })),
      execute: vi.fn(),
    } as unknown as Runtime;

    const out = await runCrmHygieneSummary({
      runtime: fakeRuntime,
      adapter,
      defaultLimiter: new TaxLookupLimiter(),
      orgId: ORG_ID,
      actor,
      input: { includeTaxLookup: true, limit: 25 },
    });

    expect(lookup).not.toHaveBeenCalled();
    expect(out.taxLookupEnabled).toBe(false);
    expect(out.taxLookupApplied).toBe(false);
    expect(out.taxLookupStopReason).toBe('disabled');
  });

  it('refreshes uncached B2B MST outside tx while excluding HKD from caching', async () => {
    const callOrder: string[] = [];
    const executeSpy = vi.fn(async () => {
      callOrder.push('tx_write_cache');
      return { hitCount: 0, missCount: 2 };
    });
    let queryCount = 0;
    const querySpy = vi.fn(async () => {
      queryCount += 1;
      callOrder.push(`tx_read_${queryCount}`);
      if (queryCount === 1) {
        return {
          bouncedEmails: [],
          mstRisks: [],
          summary: { bouncedCount: 0, mstRiskCount: 0, mstAddressDriftCount: 0, impactedOpenDeals: 0 },
          taxLookupEnabled: true,
          taxLookupApplied: false,
          taxLookupStopReason: null,
          uncachedTaxLookupParties: [
            {
              partyId: PARTY_ID,
              partyName: 'Corp A',
              partyVersion: 1,
              taxCode: '0301112224',
              storedAddress: '1 Old St',
              isHumanVerified: false,
            },
            {
              partyId: '00000000-0000-4000-8000-0000000000p2',
              partyName: 'HKD Hoa',
              partyVersion: 1,
              taxCode: '0301112225',
              storedAddress: '2 Old St',
              isHumanVerified: false,
            },
          ],
        };
      }
      return {
        bouncedEmails: [],
        mstRisks: [
          {
            partyId: PARTY_ID,
            partyKind: 'organization',
            partyName: 'Corp A',
            partyVersion: 1,
            taxCode: '0301112224',
            cacheId: CACHE_ID,
            mstStatus: 'suspended',
            statusText: 'Tạm ngừng kinh doanh',
            storedAddress: '1 Old St',
            registeredAddress: '99 New St',
            addressDrifted: true,
            fetchedAt: '2026-12-15T10:00:00.000Z',
            hasOpenDeal: true,
            hasSentQuote: false,
            latestDealId: null,
          },
        ],
        summary: { bouncedCount: 0, mstRiskCount: 1, mstAddressDriftCount: 1, impactedOpenDeals: 1 },
        taxLookupEnabled: true,
        taxLookupApplied: false,
        taxLookupStopReason: null,
        uncachedTaxLookupParties: [],
      };
    });

    const adapter: PartyTaxLookupOptions = {
      provider: {
        id: 'casso',
        lookup: async (code) => {
          callOrder.push(`http_${code}`);
          if (code === '0301112225') {
            return {
              found: true,
              taxCode: code,
              name: 'Ho kinh doanh Hoa',
              address: '2 New St',
              statusText: 'Đang hoạt động',
              source: 'casso',
            };
          }
          return {
            found: true,
            taxCode: code,
            name: 'Corp A',
            address: '99 New St',
            statusText: 'Tạm ngừng kinh doanh',
            source: 'casso',
          };
        },
      },
      limiter: new TaxLookupLimiter(),
    };

    const res = await runCrmHygieneSummary({
      runtime: { query: querySpy, execute: executeSpy } as unknown as Runtime,
      adapter,
      defaultLimiter: new TaxLookupLimiter(),
      orgId: ORG_ID,
      actor,
      input: { includeTaxLookup: true, limit: 25 },
    });

    expect(callOrder).toEqual(['tx_read_1', 'http_0301112224', 'http_0301112225', 'tx_write_cache', 'tx_read_2']);
    expect(executeSpy).toHaveBeenCalledWith(
      'kernel.party.tax_lookup_batch',
      expect.objectContaining({
        misses: expect.arrayContaining([
          expect.objectContaining({ taxCode: '0301112224', household: false }),
          expect.objectContaining({ taxCode: '0301112225', household: true }),
        ]),
      }),
      expect.anything(),
    );
    expect(res.taxLookupApplied).toBe(true);
    expect(res.mstRisks).toHaveLength(1);
    expect(res.mstRisks[0]?.mstStatus).toBe('suspended');
  });

  it('builds Dy follow-up drafts for customer_bounced and mst_status_changed with AI on and AI off fallback', async () => {
    const gen: CrmFollowupGenerator = async () => ({
      output: {
        lead: 'Bên mình nhắn qua đây để nhờ anh/chị cập nhật giúp thông tin nhận chứng từ.',
        closing: 'Anh/chị phản hồi giúp bên mình khi tiện nhé.',
      },
      usage: { inputTokens: 20, outputTokens: 15 },
    });
    const ai = crmFollowupAi(new InboxReader({ baseURL: 'http://invalid/v1', apiKey: null, model: 'test' }, { crmFollowup: gen }), new DraftBudget({ perUserPerMinute: 100, perOrgPerMinute: 100 }));
    const off = crmFollowupAi(null, new DraftBudget({ perUserPerMinute: 100, perOrgPerMinute: 100 }));

    const bounceAiDraft = await draftCrmFollowup(
      { ai },
      ORG_ID,
      USER_ID,
      {
        nextStepId: null,
        reason: 'customer_bounced',
        dealId: null,
        contactName: 'Anh Nam',
        contactEmail: null,
        orgName: 'Ludy Shop',
        days: 3,
        quote: null,
      },
      undefined,
    );
    expect(bounceAiDraft.ai).toBe('used');
    expect(bounceAiDraft.reason).toBe('customer_bounced');
    expect(bounceAiDraft.text).toContain('3 ngày');

    const mstOffDraft = await draftCrmFollowup(
      { ai: off },
      ORG_ID,
      USER_ID,
      {
        nextStepId: null,
        reason: 'mst_status_changed',
        dealId: null,
        contactName: 'Công ty Hưng Thịnh',
        contactEmail: 'acc@ht.test',
        orgName: 'Ludy Shop',
        days: 0,
        quote: null,
      },
      undefined,
    );
    expect(mstOffDraft.ai).toBe('off');
    expect(mstOffDraft.reason).toBe('mst_status_changed');
    expect(mstOffDraft.text).toContain('mã số thuế');
  });
});
