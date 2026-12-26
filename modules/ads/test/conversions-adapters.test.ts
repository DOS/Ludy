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
  parseConversionVendorResponse,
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

    // Meta CAPI hashes digits-only without leading `+`; Google/TikTok hash E.164 with `+`.
    expect(hashPhoneForCapi('0901-234-567', 'meta_capi')).toBe(sha256Hex('84901234567'));
    expect(hashPhoneForCapi('0901-234-567', 'google_offline')).toBe(sha256Hex('+84901234567'));
    expect(hashPhoneForCapi('0901-234-567', 'tiktok_events')).toBe(sha256Hex('+84901234567'));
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
    expect(assertPinnedVendorUrl(`https://${PINNED_CAPI_HOSTS.meta_capi}/v24.0/12345/events`, 'meta_capi').hostname).toBe('graph.facebook.com');
    expect(assertPinnedVendorUrl(`https://${PINNED_CAPI_HOSTS.google_offline}/v26/customers/1234567890:uploadClickConversions`, 'google_offline').hostname).toBe('googleads.googleapis.com');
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
      clickTouchedAtIso: '2026-12-20T09:00:00.000Z',
    });
    expect(metaReq.url).toBe('https://graph.facebook.com/v24.0/1234567890/events');
    expect(metaReq.headers.Authorization).toBe('Bearer secret-meta-token');
    expect(metaReq.body.test_event_code).toBe('TEST42');
    const metaPayload = JSON.stringify(metaReq.body);
    expect(metaPayload).toContain(emailHash!);
    expect(metaPayload).toContain(phoneHash!);
    expect(metaPayload).toContain(`fb.1.${Date.parse('2026-12-20T09:00:00.000Z')}.fb_click_123`);
    expect(metaPayload).not.toContain('buyer@example.com');
    expect(metaPayload).not.toContain('0901234567');

    // Meta/TikTok test mode with a real token refuses to send without testEventCode.
    expect(() =>
      buildConversionVendorRequest({
        platform: 'meta_capi',
        pixelOrDatasetId: '1234567890',
        conversionActionId: null,
        accessToken: 'secret-meta-token',
        testMode: true,
        testEventCode: null,
        eventId,
        eventName: 'Purchase',
        eventTimeIso: '2026-12-20T10:00:00Z',
        valueAmount: '550000',
        currency: 'VND',
        emailSha256: emailHash,
        phoneSha256: phoneHash,
        clickId: null,
        clickIdKind: null,
      }),
    ).toThrow(/TEST_EVENT_CODE_REQUIRED/);

    const googleReq = buildConversionVendorRequest({
      platform: 'google_offline',
      pixelOrDatasetId: '123-456-7890',
      conversionActionId: '987654321',
      accessToken: 'secret-google-token',
      developerToken: 'dev-tok-123',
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
    expect(googleReq.url).toBe('https://googleads.googleapis.com/v26/customers/1234567890:uploadClickConversions');
    expect(googleReq.headers['developer-token']).toBe('dev-tok-123');
    expect(googleReq.body.validateOnly).toBe(true);
    expect((googleReq.body.conversions as Array<Record<string, unknown>>)[0]?.conversionAction).toBe(
      'customers/1234567890/conversionActions/987654321',
    );

    // Non-numeric Google customer ID (e.g. '---') is rejected.
    expect(() =>
      buildConversionVendorRequest({
        platform: 'google_offline',
        pixelOrDatasetId: '---',
        conversionActionId: '987654321',
        accessToken: 'secret-google-token',
        developerToken: 'dev-tok-123',
        testMode: true,
        testEventCode: null,
        eventId,
        eventName: 'Purchase',
        eventTimeIso: '2026-12-20T10:00:00Z',
        valueAmount: '100',
        currency: 'USD',
        emailSha256: null,
        phoneSha256: null,
        clickId: null,
        clickIdKind: null,
      }),
    ).toThrow(/INVALID_CUSTOMER_ID/);

    // Google Offline requires conversionActionId and developerToken for non-stub delivery.
    expect(() =>
      buildConversionVendorRequest({
        platform: 'google_offline',
        pixelOrDatasetId: '1234567890',
        conversionActionId: null,
        accessToken: 'secret-google-token',
        developerToken: 'dev-tok-123',
        testMode: true,
        testEventCode: null,
        eventId,
        eventName: 'Purchase',
        eventTimeIso: '2026-12-20T10:00:00Z',
        valueAmount: '100',
        currency: 'USD',
        emailSha256: null,
        phoneSha256: null,
        clickId: null,
        clickIdKind: null,
      }),
    ).toThrow(/INVALID_CONVERSION_ACTION_ID/);

    expect(() =>
      buildConversionVendorRequest({
        platform: 'google_offline',
        pixelOrDatasetId: '1234567890',
        conversionActionId: '987654321',
        accessToken: 'secret-google-token',
        developerToken: null,
        testMode: true,
        testEventCode: null,
        eventId,
        eventName: 'Purchase',
        eventTimeIso: '2026-12-20T10:00:00Z',
        valueAmount: '100',
        currency: 'USD',
        emailSha256: null,
        phoneSha256: null,
        clickId: null,
        clickIdKind: null,
      }),
    ).toThrow(/GOOGLE_DEVELOPER_TOKEN_REQUIRED/);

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
    expect(tiktokReq.body.event_source).toBe('web');
    expect(tiktokReq.body.test_event_code).toBe('TEST_TT');
    expect((tiktokReq.body.data as Array<Record<string, unknown>>)[0]?.event).toBe('CompletePayment');
  });

  it('sanitizes vendor responses, parses platform 2xx errors, masks token suffixes, and calculates EMQ and backoff deterministically', () => {
    const raw = 'Error for user@example.com phone +84901234567 Bearer secret_tok_123 Access-Token: tt_secret_999 {"access_token":"json_tok_888"} at https://evil.test/x <script>alert(1)</script> ' + 'A'.repeat(300);
    const clean = sanitizeVendorResponseSummary(raw)!;
    expect(clean.length).toBeLessThanOrEqual(240);
    expect(clean).not.toContain('user@example.com');
    expect(clean).not.toContain('84901234567');
    expect(clean).not.toContain('secret_tok_123');
    expect(clean).not.toContain('tt_secret_999');
    expect(clean).not.toContain('json_tok_888');
    expect(clean).not.toContain('https://evil.test');
    expect(clean).not.toContain('<script>');

    // Platform-aware HTTP 200 application error parsing.
    expect(parseConversionVendorResponse('google_offline', 200, JSON.stringify({ results: [{}] })).ok).toBe(true);
    expect(
      parseConversionVendorResponse(
        'google_offline',
        200,
        JSON.stringify({ partialFailureError: { code: 3, message: 'INVALID_ARGUMENT' } }),
      ),
    ).toEqual({ ok: false, errorCode: 'GOOGLE_PARTIAL_FAILURE', retryable: false });
    expect(
      parseConversionVendorResponse(
        'google_offline',
        200,
        JSON.stringify({ partialFailureError: { code: 14, message: 'UNAVAILABLE' } }),
      ),
    ).toEqual({ ok: false, errorCode: 'GOOGLE_PARTIAL_FAILURE', retryable: true });
    expect(parseConversionVendorResponse('tiktok_events', 200, JSON.stringify({ code: 0, message: 'OK' })).ok).toBe(true);
    expect(
      parseConversionVendorResponse('tiktok_events', 200, JSON.stringify({ code: 40002, message: 'Invalid pixel' })),
    ).toEqual({ ok: false, errorCode: 'TIKTOK_API_40002', retryable: false });
    expect(
      parseConversionVendorResponse('tiktok_events', 200, JSON.stringify({ code: 40100, message: 'Rate limited' })),
    ).toEqual({ ok: false, errorCode: 'TIKTOK_API_40100', retryable: true });
    expect(parseConversionVendorResponse('meta_capi', 200, JSON.stringify({ events_received: 1 })).ok).toBe(true);
    expect(
      parseConversionVendorResponse('meta_capi', 200, JSON.stringify({ error: { message: 'Invalid OAuth' } })),
    ).toEqual({ ok: false, errorCode: 'META_API_ERROR', retryable: false });
    expect(
      parseConversionVendorResponse(
        'meta_capi',
        400,
        JSON.stringify({ error: { code: 17, message: 'User request limit reached', is_transient: true } }),
      ),
    ).toEqual({ ok: false, errorCode: 'META_TRANSIENT_17', retryable: true });
    expect(
      parseConversionVendorResponse(
        'meta_capi',
        400,
        JSON.stringify({ error: { code: 80004, message: 'Too many calls' } }),
      ),
    ).toEqual({ ok: false, errorCode: 'META_TRANSIENT_80004', retryable: true });
    expect(
      parseConversionVendorResponse(
        'meta_capi',
        400,
        JSON.stringify({ error: { code: 100, message: 'Invalid parameter', is_transient: false } }),
      ),
    ).toEqual({ ok: false, errorCode: 'HTTP_400', retryable: false });
    expect(parseConversionVendorResponse('meta_capi', 200, '<html>bad gateway</html>')).toEqual({
      ok: false,
      errorCode: 'UNPARSEABLE_RESPONSE',
      retryable: true,
    });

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
