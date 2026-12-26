// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for pure Outbound Ad Conversions API adapters, SHA-256 PII normalization,
// deterministic deduplication, SSRF host pinning, response sanitization, and EMQ math (#13108).
import { describe, expect, it } from 'vitest';
import {
  assertPinnedVendorUrl,
  buildConversionVendorRequest,
  computeConversionBackoffSeconds,
  computeConversionEventId,
  computeEmqScorePct,
  computePercentString,
  hashEmailForCapi,
  hashPhoneForCapi,
  isRetryableHttpStatus,
  maskConversionTokenSuffix,
  normalizeEmailForCapi,
  normalizePhoneE164ForCapi,
  PINNED_CAPI_HOSTS,
  sanitizeVendorResponseSummary,
  sha256Hex,
} from '../src/conversions-adapters.ts';

describe('PII normalization and SHA-256 hashing (#13108)', () => {
  it('normalizes and hashes emails deterministically (trim + lowercase)', () => {
    expect(normalizeEmailForCapi('  Minh.Anh@Example.COM  ')).toBe('minh.anh@example.com');
    expect(normalizeEmailForCapi('invalid-email')).toBeNull();
    expect(normalizeEmailForCapi('a b@example.com')).toBeNull();
    expect(normalizeEmailForCapi('a@.example.com')).toBeNull();
    expect(normalizeEmailForCapi('')).toBeNull();
    expect(normalizeEmailForCapi(null)).toBeNull();

    const hashA = hashEmailForCapi('  Minh.Anh@Example.COM ');
    const hashB = hashEmailForCapi('minh.anh@example.com');
    expect(hashA).toBe(sha256Hex('minh.anh@example.com'));
    expect(hashA).toBe(hashB);
    expect(hashA).toMatch(/^[0-9a-f]{64}$/);
  });

  it('normalizes Vietnamese and international phones to E.164 and hashes deterministically', () => {
    expect(normalizePhoneE164ForCapi('0901 234 567')).toBe('+84901234567');
    expect(normalizePhoneE164ForCapi('+84 (901) 234-567')).toBe('+84901234567');
    expect(normalizePhoneE164ForCapi('84901234567')).toBe('+84901234567');
    expect(normalizePhoneE164ForCapi('901234567')).toBe('+84901234567');
    expect(normalizePhoneE164ForCapi('+1 (415) 555-0199')).toBe('+14155550199');
    expect(normalizePhoneE164ForCapi('0044 20 7946 0958')).toBe('+442079460958');
    expect(normalizePhoneE164ForCapi('123')).toBeNull();
    expect(normalizePhoneE164ForCapi('abc')).toBeNull();

    const hashLocal = hashPhoneForCapi('0901-234-567');
    const hashE164 = hashPhoneForCapi('+84901234567');
    expect(hashLocal).toBe(sha256Hex('+84901234567'));
    expect(hashLocal).toBe(hashE164);
  });

  it('computes deterministic 64-char hex deduplication event_id scoped by org, destination, and source', () => {
    const orgId = '00000000-0000-4000-8000-000000000001';
    const destId = '00000000-0000-4000-8000-000000000002';
    const srcId = '00000000-0000-4000-8000-000000000003';
    const id1 = computeConversionEventId(orgId, destId, 'sales_order', srcId);
    const id2 = computeConversionEventId(orgId.toUpperCase(), destId, 'sales_order', srcId.toUpperCase());
    const idOther = computeConversionEventId(orgId, destId, 'deal', srcId);
    expect(id1).toMatch(/^[0-9a-f]{64}$/);
    expect(id1).toBe(id2);
    expect(id1).not.toBe(idOther);
  });
});

describe('SSRF host pinning and vendor payload builders (#13108)', () => {
  it('accepts only exact pinned HTTPS vendor hosts and blocks SSRF bypasses', () => {
    expect(assertPinnedVendorUrl(`https://${PINNED_CAPI_HOSTS.meta_capi}/v21.0/12345/events`, 'meta_capi').hostname).toBe('graph.facebook.com');
    expect(assertPinnedVendorUrl(`https://${PINNED_CAPI_HOSTS.google_offline}/v18/customers/123:uploadClickConversions`, 'google_offline').hostname).toBe('googleads.googleapis.com');
    expect(assertPinnedVendorUrl(`https://${PINNED_CAPI_HOSTS.tiktok_events}/open_api/v1.3/event/track/`, 'tiktok_events').hostname).toBe('business-api.tiktok.com');

    const blocked: Array<[string, 'meta_capi' | 'google_offline' | 'tiktok_events']> = [
      ['http://graph.facebook.com/v21.0/123/events', 'meta_capi'],
      ['https://graph.facebook.com:8443/v21.0/123/events', 'meta_capi'],
      ['https://user:pass@graph.facebook.com/v21.0/123/events', 'meta_capi'],
      ['https://evil.graph.facebook.com/v21.0/123/events', 'meta_capi'],
      ['https://graph.facebook.com.evil.test/v21.0/123/events', 'meta_capi'],
      ['https://169.254.169.254/latest/meta-data/', 'meta_capi'],
      ['https://127.0.0.1/events', 'meta_capi'],
      ['https://[::1]/events', 'meta_capi'],
      ['https://googleads.googleapis.com/v18/customers/123', 'meta_capi'],
      ['https://graph.facebook.com/v21.0/../admin', 'meta_capi'],
      ['https://graph.facebook.com/v21.0/%2e%2e/admin', 'meta_capi'],
    ];
    for (const [url, platform] of blocked) {
      expect(() => assertPinnedVendorUrl(url, platform), url).toThrow();
    }
  });

  it('builds pinned Meta CAPI, Google Offline, and TikTok Events requests with hashed signals and decimal values', () => {
    const emailHash = hashEmailForCapi('buyer@example.com');
    const phoneHash = hashPhoneForCapi('0901234567');
    const eventId = computeConversionEventId(
      '00000000-0000-4000-8000-000000000001',
      '00000000-0000-4000-8000-000000000002',
      'sales_order',
      '00000000-0000-4000-8000-000000000003',
    );

    const metaReq = buildConversionVendorRequest({
      platform: 'meta_capi',
      pixelOrDatasetId: '1234567890',
      conversionActionId: null,
      accessToken: 'secret-meta-token',
      testMode: true,
      testEventCode: 'TEST42',
      eventId,
      eventName: 'Purchase',
      eventTimeIso: '2026-12-20T10:00:00Z',
      valueAmount: '550000.5000',
      currency: 'VND',
      emailSha256: emailHash,
      phoneSha256: phoneHash,
      clickId: 'fb_click_123',
      clickIdKind: 'fbclid',
    });
    expect(metaReq.url).toBe('https://graph.facebook.com/v21.0/1234567890/events');
    expect(metaReq.headers.Authorization).toBe('Bearer secret-meta-token');
    expect(metaReq.body.test_event_code).toBe('TEST42');
    const metaPayload = JSON.stringify(metaReq.body);
    expect(metaPayload).toContain(emailHash!);
    expect(metaPayload).toContain(phoneHash!);
    expect(metaPayload).not.toContain('buyer@example.com');
    expect(metaPayload).not.toContain('0901234567');

    const googleReq = buildConversionVendorRequest({
      platform: 'google_offline',
      pixelOrDatasetId: '123-456-7890',
      conversionActionId: '987654321',
      accessToken: 'secret-google-token',
      testMode: true,
      testEventCode: null,
      eventId,
      eventName: 'Purchase',
      eventTimeIso: '2026-12-20T10:00:00Z',
      valueAmount: '125.75',
      currency: 'USD',
      emailSha256: emailHash,
      phoneSha256: phoneHash,
      clickId: 'gclid_abc',
      clickIdKind: 'gclid',
    });
    expect(googleReq.url).toBe('https://googleads.googleapis.com/v18/customers/1234567890:uploadClickConversions');
    expect(googleReq.body.validateOnly).toBe(true);
    expect((googleReq.body.conversions as Array<Record<string, unknown>>)[0]?.conversionAction).toBe(
      'customers/1234567890/conversionActions/987654321',
    );

    const tiktokReq = buildConversionVendorRequest({
      platform: 'tiktok_events',
      pixelOrDatasetId: 'TTPIXEL99',
      conversionActionId: null,
      accessToken: 'secret-tt-token',
      testMode: true,
      testEventCode: 'TEST_TT',
      eventId,
      eventName: 'Purchase',
      eventTimeIso: '2026-12-20T10:00:00Z',
      valueAmount: '250000',
      currency: 'VND',
      emailSha256: emailHash,
      phoneSha256: phoneHash,
      clickId: 'ttclid_xyz',
      clickIdKind: 'ttclid',
    });
    expect(tiktokReq.url).toBe('https://business-api.tiktok.com/open_api/v1.3/event/track/');
    expect(tiktokReq.headers['Access-Token']).toBe('secret-tt-token');
    expect(tiktokReq.body.test_event_code).toBe('TEST_TT');
    expect((tiktokReq.body.data as Array<Record<string, unknown>>)[0]?.event).toBe('CompletePayment');
  });

  it('sanitizes vendor responses, masks token suffixes, and calculates EMQ and backoff deterministically', () => {
    const raw = 'Error for user@example.com phone +84901234567 Bearer secret_tok_123 at https://evil.test/x <script>alert(1)</script> ' + 'A'.repeat(300);
    const clean = sanitizeVendorResponseSummary(raw)!;
    expect(clean.length).toBeLessThanOrEqual(240);
    expect(clean).not.toContain('user@example.com');
    expect(clean).not.toContain('84901234567');
    expect(clean).not.toContain('secret_tok_123');
    expect(clean).not.toContain('https://evil.test');
    expect(clean).not.toContain('<script>');

    expect(maskConversionTokenSuffix('short')).toBe('...hort');
    expect(maskConversionTokenSuffix('abc')).toBe('****');
    expect(computeConversionBackoffSeconds(1)).toBe(60);
    expect(computeConversionBackoffSeconds(3)).toBe(900);
    expect(computeConversionBackoffSeconds(10)).toBe(14400);
    expect(isRetryableHttpStatus(429)).toBe(true);
    expect(isRetryableHttpStatus(503)).toBe(true);
    expect(isRetryableHttpStatus(400)).toBe(false);
    expect(computePercentString(3, 4)).toBe('75.0');
    expect(computeEmqScorePct({ eligibleCount: 10, withEmailCount: 8, withPhoneCount: 5, withClickIdCount: 5 })).toBe('62.0');
  });
});
