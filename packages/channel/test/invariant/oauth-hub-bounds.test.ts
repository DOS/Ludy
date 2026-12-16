// SPDX-License-Identifier: AGPL-3.0-only
// Security invariant suite for OAuthHubClient bounded JSON response size, fail-closed errors, and secret non-leakage (#9354).
// Self-contained under test/invariant/: imports only vitest and the module under test.
import { describe, expect, it } from 'vitest';
import { OAUTH_HUB_MAX_BODY_BYTES, OAuthHubClient, OAuthHubError } from '../../src/oauth-hub.ts';

const HUB_URL = 'https://oauth-hub.example.test';
const API_KEY = 'hub-secret-key-not-logged-0123456789';
const CONN_ID = '11111111-2222-4333-8444-555555555555';
const NOW = new Date('2026-12-16T04:00:00Z');

describe('OAuthHubClient response size invariants (#9354)', () => {
  it('rejects responses whose declared Content-Length exceeds OAUTH_HUB_MAX_BODY_BYTES without pulling stream chunks or leaking secrets', async () => {
    for (const status of [200, 401]) {
      for (const contentLength of [String(OAUTH_HUB_MAX_BODY_BYTES + 1), `128, ${OAUTH_HUB_MAX_BODY_BYTES + 1}`]) {
        let pulled = 0;
        let cancelled = false;
        const client = new OAuthHubClient({
          baseUrl: HUB_URL,
          apiKey: API_KEY,
          fetch: async () => {
            const stream = new ReadableStream<Uint8Array>(
              {
                pull(controller) {
                  pulled += 1;
                  controller.enqueue(new TextEncoder().encode(JSON.stringify({ access_token: 'RAW-SECRET-TOKEN', apiKey: API_KEY })));
                  controller.close();
                },
                cancel() {
                  cancelled = true;
                },
              },
              new CountQueuingStrategy({ highWaterMark: 0 }),
            );
            return new Response(stream, {
              status,
              headers: {
                'content-type': 'application/json',
                'content-length': contentLength,
              },
            });
          },
        });

        const err = await client.resolveCredential('youtube', CONN_ID).catch((e: unknown) => e);
        expect(err).toBeInstanceOf(OAuthHubError);
        expect(err).toMatchObject({ kind: 'transient', code: 'RESPONSE_TOO_LARGE' });
        expect((err as Error).message).not.toContain(API_KEY);
        expect((err as Error).message).not.toContain('RAW-SECRET-TOKEN');
        expect(cancelled).toBe(true);
        expect(pulled).toBe(0);
      }
    }
  });

  it('aborts chunked or spoofed-Content-Length streams once bytes exceed OAUTH_HUB_MAX_BODY_BYTES without leaking secrets', async () => {
    const chunkSize = 1024 * 1024;
    const chunksToExceed = Math.floor(OAUTH_HUB_MAX_BODY_BYTES / chunkSize) + 1;

    for (const headers of [
      { 'content-type': 'application/json' },
      { 'content-type': 'application/json', 'content-length': '64' },
    ]) {
      let pulled = 0;
      let cancelled = false;
      const client = new OAuthHubClient({
        baseUrl: HUB_URL,
        apiKey: API_KEY,
        fetch: async () => {
          const stream = new ReadableStream<Uint8Array>(
            {
              pull(controller) {
                pulled += 1;
                if (pulled === 1) {
                  const prefix = `{"connectionId":"${CONN_ID}","provider":"youtube","access_token":"RAW-LEAK-${API_KEY}","padding":"`;
                  const first = new Uint8Array(chunkSize).fill(97);
                  first.set(new TextEncoder().encode(prefix));
                  controller.enqueue(first);
                } else {
                  controller.enqueue(new Uint8Array(chunkSize).fill(97));
                }
              },
              cancel() {
                cancelled = true;
              },
            },
            new CountQueuingStrategy({ highWaterMark: 0 }),
          );
          return new Response(stream, { status: 200, headers });
        },
      });

      const err = await client.resolveCredential('youtube', CONN_ID).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(OAuthHubError);
      expect(err).toMatchObject({ kind: 'transient', code: 'RESPONSE_TOO_LARGE' });
      expect((err as Error).message).not.toContain(API_KEY);
      expect((err as Error).message).not.toContain('RAW-LEAK');
      expect(cancelled).toBe(true);
      expect(pulled).toBe(chunksToExceed);
    }
  });

  it('preserves HTTP 429 Retry-After backoff when an oversized response fails closed', async () => {
    const oversizedChunk = new Uint8Array(1024 * 1024);
    for (const mode of ['oversized_header', 'oversized_stream'] as const) {
      let cancelled = false;
      const client = new OAuthHubClient({
        baseUrl: HUB_URL,
        apiKey: API_KEY,
        now: () => NOW,
        fetch: async () => {
          const stream = new ReadableStream<Uint8Array>(
            {
              pull(controller) {
                controller.enqueue(oversizedChunk);
              },
              cancel() {
                cancelled = true;
              },
            },
            new CountQueuingStrategy({ highWaterMark: 0 }),
          );
          return new Response(stream, {
            status: 429,
            headers: {
              'content-type': 'application/json',
              'retry-after': '120',
              ...(mode === 'oversized_header' ? { 'content-length': String(OAUTH_HUB_MAX_BODY_BYTES + 1) } : {}),
            },
          });
        },
      });
      const rateErr = await client.resolveCredential('youtube', CONN_ID).catch((e: unknown) => e);
      expect(rateErr).toBeInstanceOf(OAuthHubError);
      expect(rateErr).toMatchObject({ kind: 'rate_limited', code: '429' });
      expect((rateErr as OAuthHubError).retryAt?.toISOString()).toBe(new Date(NOW.getTime() + 120_000).toISOString());
      expect(cancelled).toBe(true);
    }
  });

  it('accepts valid JSON payloads right at OAUTH_HUB_MAX_BODY_BYTES', async () => {
    const prefix = JSON.stringify({
      connectionId: CONN_ID,
      provider: 'facebook-page',
      access_token: 'RAW-FB-TOKEN',
      metadata: { pad: '' },
    });
    const baseBytes = new TextEncoder().encode(prefix).byteLength;
    const padLen = OAUTH_HUB_MAX_BODY_BYTES - baseBytes;
    const bytes = new TextEncoder().encode(prefix.replace('"pad":""', `"pad":"${'x'.repeat(padLen)}"`));
    expect(bytes.byteLength).toBe(OAUTH_HUB_MAX_BODY_BYTES);

    const client = new OAuthHubClient({
      baseUrl: HUB_URL,
      apiKey: API_KEY,
      fetch: async () => {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(bytes.subarray(0, 2 * 1024 * 1024));
            controller.enqueue(bytes.subarray(2 * 1024 * 1024));
            controller.close();
          },
        });
        return new Response(stream, { status: 200, headers: { 'content-type': 'application/json' } });
      },
    });

    const cred = await client.resolveCredential('facebook-page', CONN_ID);
    expect(cred.access_token).toBe('RAW-FB-TOKEN');
  });
});
