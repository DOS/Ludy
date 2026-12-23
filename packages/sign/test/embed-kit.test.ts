// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for @ludy/sign Developer Embed & Webhook Verification Kit (#11870, eSign Wave 38A, Slice 107).
import { describe, expect, it, vi } from 'vitest';
import {
  LUDY_SIGN_WEBHOOK_DEFAULT_TOLERANCE_SECONDS,
  computeLudySignWebhookSignature,
  extractLudySignWebhookHeaders,
  listenLudySignEmbedEvents,
  normalizeLudySignOrigin,
  parseLudySignWebhookSignatures,
  verifyLudySignPostMessage,
  verifyLudySignWebhookSignature,
} from '../src/embed-kit.ts';
import type { LudySignEmbedMessageEventLike } from '../src/embed.ts';

const SAMPLE_SECRET = `whsec_${'a'.repeat(32)}`;
const ROTATED_SECRET = `whsec_${'b'.repeat(32)}`;
const SAMPLE_BODY = JSON.stringify({
  eventId: '00000000-0000-4000-8000-000000000001',
  eventType: 'sign.envelope.completed',
  occurredAt: '2026-12-22T10:00:00.000Z',
  orgId: '00000000-0000-4000-8000-000000000002',
  envelopeId: '00000000-0000-4000-8000-000000000003',
  status: 'completed',
});

describe('normalizeLudySignOrigin', () => {
  it('accepts strict https:// origins and normalizes case', () => {
    expect(normalizeLudySignOrigin('https://App.Ludy.VN')).toBe('https://app.ludy.vn');
    expect(normalizeLudySignOrigin('https://sign.example.com/')).toBe('https://sign.example.com');
  });

  it('rejects non-HTTPS URLs, credentials, paths, query strings, and fragments', () => {
    expect(normalizeLudySignOrigin('http://app.ludy.vn')).toBeNull();
    expect(normalizeLudySignOrigin('https://user:pass@app.ludy.vn')).toBeNull();
    expect(normalizeLudySignOrigin('https://app.ludy.vn/-/sign')).toBeNull();
    expect(normalizeLudySignOrigin('https://app.ludy.vn/?embed=1')).toBeNull();
    expect(normalizeLudySignOrigin('https://app.ludy.vn/#token')).toBeNull();
    expect(normalizeLudySignOrigin('not-a-url')).toBeNull();
  });
});

describe('verifyLudySignPostMessage and listenLudySignEmbedEvents', () => {
  it('rejects invalid origins, wrong source windows, and non-eSign payloads', () => {
    const iframeWindow = { id: 'sign-iframe-1' };

    expect(
      verifyLudySignPostMessage(
        {
          origin: 'https://evil.example.com',
          source: iframeWindow,
          data: { type: 'ludy:sign:signed', status: 'signed' },
        },
        { expectedOrigin: 'https://app.ludy.vn', expectedSource: iframeWindow },
      ),
    ).toBeNull();

    expect(
      verifyLudySignPostMessage(
        {
          origin: 'https://app.ludy.vn',
          source: { id: 'other-frame' },
          data: { type: 'ludy:sign:signed', status: 'signed' },
        },
        { expectedOrigin: 'https://app.ludy.vn', expectedSource: iframeWindow },
      ),
    ).toBeNull();

    expect(
      verifyLudySignPostMessage(
        {
          origin: 'https://app.ludy.vn',
          source: iframeWindow,
          data: { type: 'untrusted:event' },
        },
        { expectedOrigin: 'https://app.ludy.vn', expectedSource: iframeWindow },
      ),
    ).toBeNull();

    expect(
      verifyLudySignPostMessage(
        {
          origin: 'https://app.ludy.vn',
          source: iframeWindow,
          data: { type: 'ludy:sign:signed', status: 'signed', secret: 'ignored' },
        },
        { expectedOrigin: 'https://app.ludy.vn', expectedSource: iframeWindow },
      ),
    ).toEqual({ type: 'ludy:sign:signed', status: 'signed' });
  });

  it('listens to valid origin + iframe source events and unsubscribes cleanly', () => {
    const listeners = new Set<(event: LudySignEmbedMessageEventLike) => void>();
    const contentWindow = { id: 'iframe-win' };
    const onReady = vi.fn();
    const onSigned = vi.fn();
    const onDeclined = vi.fn();
    const onError = vi.fn();
    const onEvent = vi.fn();

    const stop = listenLudySignEmbedEvents({
      expectedOrigin: 'https://app.ludy.vn',
      iframe: { contentWindow },
      onReady,
      onSigned,
      onDeclined,
      onError,
      onEvent,
      windowRef: {
        addEventListener(_type, fn) {
          listeners.add(fn);
        },
        removeEventListener(_type, fn) {
          listeners.delete(fn);
        },
      },
    });

    const dispatch = (event: LudySignEmbedMessageEventLike) => {
      for (const fn of listeners) fn(event);
    };

    // Invalid origin must be ignored.
    dispatch({
      origin: 'https://attacker.example',
      source: contentWindow,
      data: { type: 'ludy:sign:signed', status: 'signed' },
    });
    expect(onSigned).not.toHaveBeenCalled();

    // Valid events dispatch to specific and general callbacks.
    dispatch({
      origin: 'https://app.ludy.vn',
      source: contentWindow,
      data: { type: 'ludy:sign:ready', status: 'ready' },
    });
    dispatch({
      origin: 'https://app.ludy.vn',
      source: contentWindow,
      data: { type: 'ludy:sign:signed', status: 'signed' },
    });
    dispatch({
      origin: 'https://app.ludy.vn',
      source: contentWindow,
      data: { type: 'ludy:sign:declined', status: 'declined' },
    });
    dispatch({
      origin: 'https://app.ludy.vn',
      source: contentWindow,
      data: { type: 'ludy:sign:error', status: 'expired' },
    });

    expect(onReady).toHaveBeenCalledTimes(1);
    expect(onSigned).toHaveBeenCalledTimes(1);
    expect(onDeclined).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith({ type: 'ludy:sign:error', status: 'expired' });
    expect(onEvent).toHaveBeenCalledTimes(4);

    stop();
    stop();
    expect(listeners.size).toBe(0);
  });

  it('throws when given a non-HTTPS expectedOrigin', () => {
    expect(() =>
      listenLudySignEmbedEvents({
        expectedOrigin: 'http://app.ludy.vn',
        windowRef: {
          addEventListener() {},
          removeEventListener() {},
        },
      }),
    ).toThrow(/https/i);
  });
});

describe('verifyLudySignWebhookSignature', () => {
  const nowSeconds = 1_766_397_600;

  it('verifies a valid single-secret Ludy-Signature header within the replay window', () => {
    const signature = computeLudySignWebhookSignature(SAMPLE_SECRET, nowSeconds, SAMPLE_BODY);
    const result = verifyLudySignWebhookSignature({
      rawBody: SAMPLE_BODY,
      secret: SAMPLE_SECRET,
      headers: {
        'Ludy-Signature': signature,
        'Ludy-Timestamp': String(nowSeconds),
        'Ludy-Event-Id': '00000000-0000-4000-8000-000000000001',
      },
      nowSeconds: nowSeconds + 45,
    });

    expect(result).toEqual({
      ok: true,
      timestamp: nowSeconds,
      eventId: '00000000-0000-4000-8000-000000000001',
      matchedSignature: signature,
    });
  });

  it('rejects a tampered Ludy-Event-Id header that does not match the signed body eventId', () => {
    const signature = computeLudySignWebhookSignature(SAMPLE_SECRET, nowSeconds, SAMPLE_BODY);
    const result = verifyLudySignWebhookSignature({
      rawBody: SAMPLE_BODY,
      secret: SAMPLE_SECRET,
      headers: {
        'Ludy-Signature': signature,
        'Ludy-Timestamp': String(nowSeconds),
        'Ludy-Event-Id': 'tampered-replay-event-id',
      },
      nowSeconds,
    });

    expect(result).toEqual({ ok: false, reason: 'event_id_mismatch' });
  });

  it('supports dual-secret rotation headers (v1=<new>,v1=<previous>) and raw Uint8Array bodies', () => {
    const newSig = computeLudySignWebhookSignature(SAMPLE_SECRET, nowSeconds, SAMPLE_BODY);
    const prevSig = computeLudySignWebhookSignature(ROTATED_SECRET, nowSeconds, SAMPLE_BODY);
    const rawBytes = new TextEncoder().encode(SAMPLE_BODY);

    const parsed = parseLudySignWebhookSignatures(`${newSig},${prevSig}`);
    expect(parsed).toEqual([newSig, prevSig]);

    const verified = verifyLudySignWebhookSignature({
      rawBody: rawBytes,
      secret: ROTATED_SECRET,
      signatureHeader: `${newSig},${prevSig}`,
      timestampHeader: String(nowSeconds),
      nowSeconds,
    });

    expect(verified).toEqual({
      ok: true,
      timestamp: nowSeconds,
      eventId: '00000000-0000-4000-8000-000000000001',
      matchedSignature: prevSig,
    });
  });

  it('extracts canonical Ludy-* headers, Web Fetch Headers instances, and falls back to X-Ludy-* aliases', () => {
    const fetchHeaders = new Headers({
      'Ludy-Signature': `v1=${'a'.repeat(64)}`,
      'Ludy-Timestamp': '1766397600',
      'Ludy-Event-Id': 'evt_fetch',
    });
    expect(extractLudySignWebhookHeaders(fetchHeaders)).toEqual({
      signature: `v1=${'a'.repeat(64)}`,
      timestamp: '1766397600',
      eventId: 'evt_fetch',
    });

    const sig = computeLudySignWebhookSignature(SAMPLE_SECRET, nowSeconds, SAMPLE_BODY);
    const verifiedFetch = verifyLudySignWebhookSignature({
      rawBody: SAMPLE_BODY,
      secret: SAMPLE_SECRET,
      headers: new Headers({
        'Ludy-Signature': sig,
        'Ludy-Timestamp': String(nowSeconds),
        'Ludy-Event-Id': '00000000-0000-4000-8000-000000000001',
      }),
      nowSeconds,
    });
    expect(verifiedFetch).toEqual({
      ok: true,
      timestamp: nowSeconds,
      eventId: '00000000-0000-4000-8000-000000000001',
      matchedSignature: sig,
    });

    expect(
      extractLudySignWebhookHeaders({
        'X-Ludy-Signature': 'v1=' + 'a'.repeat(64),
        'X-Ludy-Timestamp': '1766397600',
        'X-Ludy-Event-Id': 'evt_alias',
      }),
    ).toEqual({
      signature: 'v1=' + 'a'.repeat(64),
      timestamp: '1766397600',
      eventId: 'evt_alias',
    });
  });

  it('rejects bad HMAC signatures, tampered bodies, and malformed headers', () => {
    const validSig = computeLudySignWebhookSignature(SAMPLE_SECRET, nowSeconds, SAMPLE_BODY);

    expect(
      verifyLudySignWebhookSignature({
        rawBody: SAMPLE_BODY,
        secret: 'whsec_wrong_secret',
        signatureHeader: validSig,
        timestampHeader: nowSeconds,
        nowSeconds,
      }),
    ).toEqual({ ok: false, reason: 'signature_mismatch' });

    expect(
      verifyLudySignWebhookSignature({
        rawBody: `${SAMPLE_BODY} `,
        secret: SAMPLE_SECRET,
        signatureHeader: validSig,
        timestampHeader: nowSeconds,
        nowSeconds,
      }),
    ).toEqual({ ok: false, reason: 'signature_mismatch' });

    expect(
      verifyLudySignWebhookSignature({
        rawBody: SAMPLE_BODY,
        secret: SAMPLE_SECRET,
        signatureHeader: 'sha256=not-v1-format',
        timestampHeader: nowSeconds,
        nowSeconds,
      }),
    ).toEqual({ ok: false, reason: 'invalid_signature_format' });
  });

  it('rejects expired and far-future timestamps outside the replay window', () => {
    const expiredTs = nowSeconds - (LUDY_SIGN_WEBHOOK_DEFAULT_TOLERANCE_SECONDS + 1);
    const expiredSig = computeLudySignWebhookSignature(SAMPLE_SECRET, expiredTs, SAMPLE_BODY);

    expect(
      verifyLudySignWebhookSignature({
        rawBody: SAMPLE_BODY,
        secret: SAMPLE_SECRET,
        signatureHeader: expiredSig,
        timestampHeader: expiredTs,
        nowSeconds,
      }),
    ).toEqual({ ok: false, reason: 'timestamp_out_of_range' });

    const futureTs = nowSeconds + (LUDY_SIGN_WEBHOOK_DEFAULT_TOLERANCE_SECONDS + 10);
    const futureSig = computeLudySignWebhookSignature(SAMPLE_SECRET, futureTs, SAMPLE_BODY);

    expect(
      verifyLudySignWebhookSignature({
        rawBody: SAMPLE_BODY,
        secret: SAMPLE_SECRET,
        signatureHeader: futureSig,
        timestampHeader: futureTs,
        nowSeconds,
      }),
    ).toEqual({ ok: false, reason: 'timestamp_out_of_range' });
  });

  it('rejects missing secret, missing timestamp, invalid timestamp, and missing signature', () => {
    expect(
      verifyLudySignWebhookSignature({
        rawBody: SAMPLE_BODY,
        secret: '   ',
        signatureHeader: 'v1=' + '0'.repeat(64),
        timestampHeader: nowSeconds,
        nowSeconds,
      }),
    ).toEqual({ ok: false, reason: 'missing_secret' });

    expect(
      verifyLudySignWebhookSignature({
        rawBody: SAMPLE_BODY,
        secret: SAMPLE_SECRET,
        signatureHeader: 'v1=' + '0'.repeat(64),
        nowSeconds,
      }),
    ).toEqual({ ok: false, reason: 'missing_timestamp' });

    expect(
      verifyLudySignWebhookSignature({
        rawBody: SAMPLE_BODY,
        secret: SAMPLE_SECRET,
        signatureHeader: 'v1=' + '0'.repeat(64),
        timestampHeader: 'not-a-timestamp',
        nowSeconds,
      }),
    ).toEqual({ ok: false, reason: 'invalid_timestamp' });

    expect(
      verifyLudySignWebhookSignature({
        rawBody: SAMPLE_BODY,
        secret: SAMPLE_SECRET,
        timestampHeader: nowSeconds,
        nowSeconds,
      }),
    ).toEqual({ ok: false, reason: 'missing_signature' });
  });
});
