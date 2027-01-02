// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for external agent ports, RFC 7523 ES256 client assertion JWTs, OAuth token caching, SSE stream parsing,
// AI meter enforcement, input validation, URL safety guards, concurrency/cleanup hardening, and no-op defaults (#5681, #5673).
import { createPrivateKey, generateKeyPairSync, getCurves, verify } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  AiBudgetExhaustedError,
  AiMeterMissingError,
  EXTERNAL_AGENT_SSE_MAX_BYTES,
  ExternalAgentHttpError,
  ExternalAgentNotConfiguredError,
  ExternalAgentStreamError,
  ExternalAgentValidationError,
  NOOP_AGENT_PROVISIONING_PORT,
  NOOP_EXTERNAL_AGENT_CHAT_PORT,
  UNMETERED,
  buildClientAssertionJwt,
  createAgentProvisioningHttpClient,
  createExternalAgentHttpClient,
  parseExternalAgentEnv,
  parseExternalAgentStreamEvent,
  withAiScope,
  type AiCall,
  type AiMeter,
  type AiUsage,
  type ExternalAgentStreamEvent,
} from '../src/index.ts';

// A curve besides P-384 that must be refused: secp256k1, the size of P-256. Bun's BoringSSL has none (#2872), so P-521
// stands in there.
const REFUSED_CURVE = getCurves().includes('secp256k1') ? 'secp256k1' : 'P-521';

function makeEcKeyPair(namedCurve = 'P-256') {
  return generateKeyPairSync('ec', {
    namedCurve,
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });
}

function makeRsaKeyPair() {
  return generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });
}

function sseResponse(chunks: string[], status = 200): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    },
  });
  return new Response(stream, {
    status,
    headers: { 'content-type': 'text/event-stream' },
  });
}

describe('parseExternalAgentEnv', () => {
  it('returns null when all AGENT_GATEWAY_* vars are unset or blank', () => {
    expect(parseExternalAgentEnv({})).toBeNull();
    expect(parseExternalAgentEnv({ AGENT_GATEWAY_URL: '   ' })).toBeNull();
  });

  it('fails fast on partial configuration', () => {
    const { privateKey } = makeEcKeyPair();
    expect(() => parseExternalAgentEnv({ AGENT_GATEWAY_CLIENT_ID: 'client-1' })).toThrow(ExternalAgentValidationError);
    expect(() => parseExternalAgentEnv({ AGENT_GATEWAY_URL: 'https://gateway.example.test' })).toThrow(ExternalAgentValidationError);
    expect(() =>
      parseExternalAgentEnv({
        AGENT_GATEWAY_URL: 'https://gateway.example.test',
        AGENT_GATEWAY_CLIENT_ID: 'client-1',
      }),
    ).toThrow(ExternalAgentValidationError);
    expect(() =>
      parseExternalAgentEnv({
        AGENT_GATEWAY_URL: 'https://gateway.example.test',
        AGENT_GATEWAY_CLIENT_ID: 'client-1',
        AGENT_GATEWAY_KEY_ID: 'kid-1',
      }),
    ).toThrow(ExternalAgentValidationError);
    expect(() =>
      parseExternalAgentEnv({
        AGENT_GATEWAY_URL: 'https://gateway.example.test',
        AGENT_GATEWAY_CLIENT_ID: 'client-1',
        AGENT_GATEWAY_KEY_ID: 'kid-1',
        AGENT_GATEWAY_PRIVATE_KEY_PEM: privateKey,
        AGENT_GATEWAY_PRIVATE_KEY_FILE: '/tmp/key.pem',
      }),
    ).toThrow(ExternalAgentValidationError);
  });

  it('enforces HTTPS except localhost, 127.0.0.1, and [::1]', () => {
    const { privateKey } = makeEcKeyPair();
    const base = {
      AGENT_GATEWAY_CLIENT_ID: 'client-1',
      AGENT_GATEWAY_KEY_ID: 'kid-1',
      AGENT_GATEWAY_PRIVATE_KEY_PEM: privateKey,
    };

    expect(() => parseExternalAgentEnv({ ...base, AGENT_GATEWAY_URL: 'http://gateway.example.test' })).toThrow(ExternalAgentValidationError);
    expect(() => parseExternalAgentEnv({ ...base, AGENT_GATEWAY_URL: 'https://user:pass@gateway.example.test' })).toThrow(ExternalAgentValidationError);
    expect(() => parseExternalAgentEnv({ ...base, AGENT_GATEWAY_URL: 'https://gateway.example.test/?foo=1' })).toThrow(ExternalAgentValidationError);
    expect(() => parseExternalAgentEnv({ ...base, AGENT_GATEWAY_URL: 'https://gateway.example.test/#frag' })).toThrow(ExternalAgentValidationError);

    expect(parseExternalAgentEnv({ ...base, AGENT_GATEWAY_URL: 'https://gateway.example.test/' })?.gatewayUrl).toBe('https://gateway.example.test');
    expect(parseExternalAgentEnv({ ...base, AGENT_GATEWAY_URL: 'http://localhost:8080/' })?.gatewayUrl).toBe('http://localhost:8080');
    expect(parseExternalAgentEnv({ ...base, AGENT_GATEWAY_URL: 'http://127.0.0.1:8080' })?.gatewayUrl).toBe('http://127.0.0.1:8080');
    expect(parseExternalAgentEnv({ ...base, AGENT_GATEWAY_URL: 'http://[::1]:8080' })?.gatewayUrl).toBe('http://[::1]:8080');
  });

  it('supports AGENT_GATEWAY_PRIVATE_KEY_FILE and escaped newlines, and rejects RSA or non-P-256 EC curves', () => {
    const { privateKey } = makeEcKeyPair('P-256');
    const rsa = makeRsaKeyPair();
    const secp256k1 = makeEcKeyPair(REFUSED_CURVE);
    const p384 = makeEcKeyPair('P-384');

    const fromFile = parseExternalAgentEnv(
      {
        AGENT_GATEWAY_URL: 'https://gateway.example.test',
        AGENT_GATEWAY_CLIENT_ID: 'client-1',
        AGENT_GATEWAY_KEY_ID: 'kid-1',
        AGENT_GATEWAY_PRIVATE_KEY_FILE: '/var/secrets/es256.pem',
      },
      (path) => {
        expect(path).toBe('/var/secrets/es256.pem');
        return privateKey;
      },
    );
    expect(fromFile?.privateKeyPem).toContain('BEGIN PRIVATE KEY');

    const escaped = parseExternalAgentEnv({
      AGENT_GATEWAY_URL: 'https://gateway.example.test',
      AGENT_GATEWAY_CLIENT_ID: 'client-1',
      AGENT_GATEWAY_KEY_ID: 'kid-1',
      AGENT_GATEWAY_PRIVATE_KEY_PEM: privateKey.replaceAll('\n', '\\n'),
    });
    expect(escaped?.privateKeyPem).toContain('\n');

    for (const badKey of [rsa.privateKey, secp256k1.privateKey, p384.privateKey]) {
      expect(() =>
        parseExternalAgentEnv({
          AGENT_GATEWAY_URL: 'https://gateway.example.test',
          AGENT_GATEWAY_CLIENT_ID: 'client-1',
          AGENT_GATEWAY_KEY_ID: 'kid-1',
          AGENT_GATEWAY_PRIVATE_KEY_PEM: badKey,
        }),
      ).toThrow(ExternalAgentValidationError);
    }
  });
});

describe('buildClientAssertionJwt', () => {
  it('creates a valid RFC 7523 ES256 JWT with 64-byte IEEE P1363 signature and redirect=error', async () => {
    const { privateKey, publicKey } = makeEcKeyPair();
    const cfg = parseExternalAgentEnv({
      AGENT_GATEWAY_URL: 'https://gateway.example.test',
      AGENT_GATEWAY_CLIENT_ID: 'ludy-cloud',
      AGENT_GATEWAY_KEY_ID: 'key-2026-12',
      AGENT_GATEWAY_PRIVATE_KEY_PEM: privateKey,
    })!;

    let capturedBody = '';
    const seenRedirects: Array<RequestRedirect | undefined> = [];
    const fetchFake: typeof fetch = async (input, init) => {
      seenRedirects.push(init?.redirect);
      const url = String(input);
      if (url.endsWith('/v1/apps/oauth/token')) {
        capturedBody = String(init?.body ?? '');
        return new Response(JSON.stringify({ access_token: 'tok-1', expires_in: 600 }), { status: 200 });
      }
      return new Response(JSON.stringify({ session_id: 'sess-1', agent_id: 'vy', status: 'active' }), { status: 200 });
    };

    const client = createExternalAgentHttpClient(cfg, {
      fetch: fetchFake,
      now: () => 1_700_000_000_123,
      randomUUID: () => 'jti-fixed-1',
    });

    const session = await client.createSession({
      agentId: 'vy',
      scope: { grantId: 'grant-1', memberId: 'user-1', subOrgId: 'org-1' },
    });
    expect(session.sessionId).toBe('sess-1');
    expect(seenRedirects).toEqual(['error', 'error']);

    const params = new URLSearchParams(capturedBody);
    expect(params.get('grant_type')).toBe('client_credentials');
    expect(params.get('client_assertion_type')).toBe('urn:ietf:params:oauth:client-assertion-type:jwt-bearer');
    expect(params.get('grant_id')).toBe('grant-1');
    expect(params.get('member')).toBe('user-1');
    expect(params.get('sub_org')).toBe('org-1');
    expect(params.get('client_id')).toBe('ludy-cloud');

    const jwt = params.get('client_assertion')!;
    const parts = jwt.split('.');
    expect(parts).toHaveLength(3);
    const header = JSON.parse(Buffer.from(parts[0]!, 'base64url').toString('utf8')) as Record<string, unknown>;
    const payload = JSON.parse(Buffer.from(parts[1]!, 'base64url').toString('utf8')) as Record<string, unknown>;
    const sig = Buffer.from(parts[2]!, 'base64url');
    expect(header).toEqual({ alg: 'ES256', typ: 'JWT', kid: 'key-2026-12' });
    expect(payload).toEqual({
      iss: 'ludy-cloud',
      sub: 'ludy-cloud',
      aud: 'https://gateway.example.test/v1/apps/oauth/token',
      iat: 1_700_000_000,
      exp: 1_700_000_300,
      jti: 'jti-fixed-1',
    });
    expect(sig.length).toBe(64);
    const ok = verify(
      'sha256',
      Buffer.from(`${parts[0]!}.${parts[1]!}`, 'utf8'),
      { key: publicKey, dsaEncoding: 'ieee-p1363' },
      sig,
    );
    expect(ok).toBe(true);
  });

  it('produces verifiable signatures directly and rejects non-P-256 keys', () => {
    const { privateKey, publicKey } = makeEcKeyPair('P-256');
    const secp256k1 = makeEcKeyPair(REFUSED_CURVE);
    const p384 = makeEcKeyPair('P-384');

    const jwt = buildClientAssertionJwt({
      clientId: 'c1',
      keyId: 'k1',
      audience: 'https://gateway.example.test/v1/apps/oauth/token',
      privateKey: createPrivateKey(privateKey),
      nowMs: 1_700_000_000_000,
      jti: 'jti-1',
    });
    const [h, p, s] = jwt.split('.') as [string, string, string];
    expect(verify('sha256', Buffer.from(`${h}.${p}`, 'utf8'), { key: publicKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(s, 'base64url'))).toBe(true);

    for (const badPem of [secp256k1.privateKey, p384.privateKey]) {
      expect(() =>
        buildClientAssertionJwt({
          clientId: 'c1',
          keyId: 'k1',
          audience: 'https://gateway.example.test/v1/apps/oauth/token',
          privateKey: createPrivateKey(badPem),
        }),
      ).toThrow(ExternalAgentValidationError);
    }
  });
});

describe('createExternalAgentHttpClient', () => {
  it('validates config timeouts and maxOutputBytes', () => {
    const { privateKey } = makeEcKeyPair();
    const base = {
      gatewayUrl: 'https://gateway.example.test',
      clientId: 'c1',
      keyId: 'k1',
      privateKeyPem: privateKey,
    };

    expect(() => createExternalAgentHttpClient({ ...base, requestTimeoutMs: 0 })).toThrow(ExternalAgentValidationError);
    expect(() => createExternalAgentHttpClient({ ...base, streamTimeoutMs: -1 })).toThrow(ExternalAgentValidationError);
    expect(() => createExternalAgentHttpClient({ ...base, maxOutputBytes: 1.5 })).toThrow(ExternalAgentValidationError);
    expect(() => createExternalAgentHttpClient({ ...base, maxOutputBytes: EXTERNAL_AGENT_SSE_MAX_BYTES + 1 })).toThrow(ExternalAgentValidationError);
  });

  it('caches tokens per (grantId, memberId, subOrgId), captures requestedAtMs before fetch, and caps TTL at 86400s', async () => {
    const { privateKey } = makeEcKeyPair();
    let nowMs = 1_700_000_000_000;
    let tokenCalls = 0;
    const authHeaders: string[] = [];

    const fetchFake: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith('/v1/apps/oauth/token')) {
        tokenCalls += 1;
        // Simulate 10s network latency during token exchange; expiry must count from requestedAtMs (before fetch).
        nowMs += 10_000;
        const expiresIn = tokenCalls === 1 ? 100 : 10_000_000;
        return new Response(JSON.stringify({ access_token: `tok-${tokenCalls}`, expires_in: expiresIn }), { status: 200 });
      }
      const headers = new Headers(init?.headers);
      authHeaders.push(headers.get('authorization') ?? '');
      return new Response(JSON.stringify({ session_id: 's1', agent_id: 'vy', status: 'active' }), { status: 200 });
    };

    const client = createExternalAgentHttpClient(
      {
        gatewayUrl: 'http://127.0.0.1:9000',
        clientId: 'c1',
        keyId: 'k1',
        privateKeyPem: privateKey,
      },
      { fetch: fetchFake, now: () => nowMs },
    );

    const scopeA = { grantId: 'g1', memberId: 'm1', subOrgId: 'o1' };
    const scopeB = { grantId: 'g1', memberId: 'm2', subOrgId: 'o1' };

    await client.createSession({ agentId: 'vy', scope: scopeA });
    await client.createSession({ agentId: 'vy', scope: scopeA });
    expect(tokenCalls).toBe(1);

    // Different member uses a distinct cached token (with huge expires_in capped to 86,400s).
    await client.createSession({ agentId: 'vy', scope: scopeB });
    expect(tokenCalls).toBe(2);

    // scopeA requested at T=0 with expires_in=100 -> expires at T=100s; refresh skew 30s -> stale at T=70s.
    // nowMs is currently T=20s (from 2 token calls); advance +50s to T=70s.
    nowMs += 50_000;
    await client.createSession({ agentId: 'vy', scope: scopeA });
    expect(tokenCalls).toBe(3);

    // Advance scopeB past 86,400s cap (currently ~80s after scopeB's request): advance 86,400s -> scopeB must refresh.
    nowMs += 86_400_000;
    await client.createSession({ agentId: 'vy', scope: scopeB });
    expect(tokenCalls).toBe(4);
    expect(authHeaders).toEqual(['Bearer tok-1', 'Bearer tok-1', 'Bearer tok-2', 'Bearer tok-3', 'Bearer tok-4']);
  });

  it('evicts expired and LRU entries when tokenCache reaches maxTokenCacheEntries', async () => {
    const { privateKey } = makeEcKeyPair();
    let nowMs = 1_700_000_000_000;
    let tokenCalls = 0;

    const client = createExternalAgentHttpClient(
      {
        gatewayUrl: 'https://gateway.example.test',
        clientId: 'c1',
        keyId: 'k1',
        privateKeyPem: privateKey,
      },
      {
        maxTokenCacheEntries: 2,
        now: () => nowMs,
        fetch: async (input) => {
          if (String(input).endsWith('/v1/apps/oauth/token')) {
            tokenCalls += 1;
            return new Response(JSON.stringify({ access_token: `tok-${tokenCalls}`, expires_in: 120 }), { status: 200 });
          }
          return new Response(JSON.stringify({ session_id: 's1', agent_id: 'vy', status: 'active' }), { status: 200 });
        },
      },
    );

    const s1 = { grantId: 'g1' };
    const s2 = { grantId: 'g2' };
    const s3 = { grantId: 'g3' };

    await client.createSession({ agentId: 'vy', scope: s1 });
    await client.createSession({ agentId: 'vy', scope: s2 });
    expect(tokenCalls).toBe(2);

    // Touch s1 so s2 becomes the LRU entry, then insert s3 -> s2 is evicted, s1 stays cached.
    await client.createSession({ agentId: 'vy', scope: s1 });
    expect(tokenCalls).toBe(2);

    await client.createSession({ agentId: 'vy', scope: s3 });
    expect(tokenCalls).toBe(3);

    // s1 should still be cached; s2 must re-exchange.
    await client.createSession({ agentId: 'vy', scope: s1 });
    expect(tokenCalls).toBe(3);

    await client.createSession({ agentId: 'vy', scope: s2 });
    expect(tokenCalls).toBe(4);

    // Expire all entries and ensure cleanup lets new inserts without stale entries lingering.
    nowMs += 120_000;
    await client.createSession({ agentId: 'vy', scope: s1 });
    expect(tokenCalls).toBe(5);
  });

  it('isolates caller abort signals from shared in-flight token exchanges and blocks post-close cache writes', async () => {
    const { privateKey } = makeEcKeyPair();
    let releaseToken!: (res: Response) => void;
    let tokenCalls = 0;

    const client = createExternalAgentHttpClient(
      {
        gatewayUrl: 'https://gateway.example.test',
        clientId: 'c1',
        keyId: 'k1',
        privateKeyPem: privateKey,
      },
      {
        fetch: async (input) => {
          if (String(input).endsWith('/v1/apps/oauth/token')) {
            tokenCalls += 1;
            return new Promise<Response>((resolve) => {
              releaseToken = resolve;
            });
          }
          return new Response(JSON.stringify({ session_id: 's1', agent_id: 'vy', status: 'active' }), { status: 200 });
        },
      },
    );

    const acA = new AbortController();
    const pA = client.createSession({ agentId: 'vy', scope: { grantId: 'g-shared' }, signal: acA.signal });
    const pB = client.createSession({ agentId: 'vy', scope: { grantId: 'g-shared' } });

    acA.abort();
    await expect(pA).rejects.toThrow();

    releaseToken(new Response(JSON.stringify({ access_token: 'tok-shared', expires_in: 300 }), { status: 200 }));
    await expect(pB).resolves.toMatchObject({ sessionId: 's1' });
    expect(tokenCalls).toBe(1);

    // Close prevents subsequent requests and cache use.
    client.close?.();
    await expect(client.createSession({ agentId: 'vy', scope: { grantId: 'g-shared' } })).rejects.toThrow(ExternalAgentValidationError);
  });

  it('streams SSE events across chunk boundaries, handles keepalives, enforces AI meter before token exchange, and sets redirect=error', async () => {
    const { privateKey } = makeEcKeyPair();
    const recorded: Array<{ call: AiCall; usage: AiUsage }> = [];
    const admitted: AiCall[] = [];
    let fetchCalls = 0;
    const seenRedirects: Array<RequestRedirect | undefined> = [];

    const fetchFake: typeof fetch = async (input, init) => {
      fetchCalls += 1;
      seenRedirects.push(init?.redirect);
      const url = String(input);
      if (url.endsWith('/v1/apps/oauth/token')) {
        return new Response(JSON.stringify({ access_token: 'tok-sse', expires_in: 300 }), { status: 200 });
      }
      expect(url).toBe('https://gateway.example.test/v1/apps/agents/vy/sessions/sess-1/messages');
      const headers = new Headers(init?.headers);
      expect(headers.get('idempotency-key')).toBe('msg-123');
      expect(headers.get('authorization')).toBe('Bearer tok-sse');
      expect(JSON.parse(String(init?.body ?? ''))).toEqual({
        type: 'user.message',
        content: [{ type: 'text', text: 'Hello Vy' }],
      });
      return sseResponse([
        ': keepalive\n\n',
        'event: session.status_running\ndata: {"session_id":"sess-1","run_id":"run-1"}\n\n',
        'event: agent.message_delta\ndata: {"session_id":"sess-1","message_id":"m1","delta":"Xin "}\n\n',
        'event: agent.message_snapshot\ndata: {"session_id":"sess-1","message_id":"m1","text":"Xin chao"}\n\n',
        'event: agent.message\ndata: {"session_id":"sess-1","message_id":"m1","role":"assistant",\ndata: "text":"Xin chao","usage":{"input_tokens":12,"output_tokens":7}}\n\n',
        'event: session.status_idle\ndata: {"session_id":"sess-1","run_id":"run-1","usage":{"input_tokens":12,"output_tokens":7}}\n\n',
      ]);
    };

    const client = createExternalAgentHttpClient(
      {
        gatewayUrl: 'https://gateway.example.test',
        clientId: 'c1',
        keyId: 'k1',
        privateKeyPem: privateKey,
      },
      { fetch: fetchFake },
    );

    // Outside withAiScope, sendMessage fails closed BEFORE any token exchange or outbound fetch.
    await expect(async () => {
      for await (const _ev of client.sendMessage({
        agentId: 'vy',
        sessionId: 'sess-1',
        scope: { grantId: 'g1' },
        text: 'Hello Vy',
        idempotencyKey: 'msg-123',
      })) {
        // unreachable
      }
    }).rejects.toThrow(AiMeterMissingError);
    expect(fetchCalls).toBe(0);

    const meter: AiMeter = {
      async admit(call) {
        admitted.push(call);
        return 'res-1';
      },
      async record(call, usage) {
        recorded.push({ call, usage });
      },
      async release() {},
    };

    const events: ExternalAgentStreamEvent[] = [];
    await withAiScope({ orgId: 'org-1', meter }, async () => {
      for await (const ev of client.sendMessage({
        agentId: 'vy',
        sessionId: 'sess-1',
        scope: { grantId: 'g1' },
        text: 'Hello Vy',
        idempotencyKey: 'msg-123',
      })) {
        events.push(ev);
      }
    });

    expect(events.map((e) => e.type)).toEqual([
      'session.status_running',
      'agent.message_delta',
      'agent.message_snapshot',
      'agent.message',
      'session.status_idle',
    ]);
    expect(seenRedirects).toEqual(['error', 'error']);
    expect(admitted[0]?.feature).toBe('kernel.coworker_chat');
    expect(admitted[0]?.module).toBe('kernel');
    expect(recorded).toHaveLength(1);
    expect(recorded[0]?.usage).toEqual({ inputTokens: 12, outputTokens: 7 });
  });

  it('blocks budget exhaustion with zero outbound calls and releases reservation on HTTP error', async () => {
    const { privateKey } = makeEcKeyPair();
    let released = 0;
    let fetchCalls = 0;

    const client = createExternalAgentHttpClient(
      {
        gatewayUrl: 'https://gateway.example.test',
        clientId: 'c1',
        keyId: 'k1',
        privateKeyPem: privateKey,
      },
      {
        fetch: async (input) => {
          fetchCalls += 1;
          if (String(input).endsWith('/v1/apps/oauth/token')) {
            return new Response(JSON.stringify({ access_token: 'tok-1', expires_in: 300 }), { status: 200 });
          }
          return new Response(JSON.stringify({ code: 'UPSTREAM_DOWN', message: 'busy\u202E' }), {
            status: 503,
            headers: { 'retry-after': '5' },
          });
        },
      },
    );

    const exhaustedMeter: AiMeter = {
      async admit() {
        throw new AiBudgetExhaustedError('org', null);
      },
      async record() {},
    };

    await expect(
      withAiScope({ orgId: 'org-1', meter: exhaustedMeter }, async () => {
        for await (const _ev of client.sendMessage({
          agentId: 'vy',
          sessionId: 's1',
          scope: { grantId: 'g1' },
          text: 'Hi',
          idempotencyKey: 'k-1',
        })) {
          // unreachable
        }
      }),
    ).rejects.toThrow(AiBudgetExhaustedError);
    // meter.admit() runs before getAccessToken, so zero network calls occur.
    expect(fetchCalls).toBe(0);

    const releasingMeter: AiMeter = {
      async admit() {
        return 'res-503';
      },
      async record() {},
      async release() {
        released += 1;
      },
    };

    await expect(
      withAiScope({ orgId: 'org-1', meter: releasingMeter }, async () => {
        for await (const _ev of client.sendMessage({
          agentId: 'vy',
          sessionId: 's1',
          scope: { grantId: 'g1' },
          text: 'Hi',
          idempotencyKey: 'k-2',
        })) {
          // unreachable
        }
      }),
    ).rejects.toMatchObject({ name: 'ExternalAgentHttpError', status: 503, retryable: true, retryAfterMs: 5000, errorCode: 'UPSTREAM_DOWN', message: 'busy' });
    expect(released).toBe(1);
    expect(fetchCalls).toBe(2);
  });

  it('cancels underlying SSE stream reader on early consumer break and bounds error bodies to 64 KiB', async () => {
    const { privateKey } = makeEcKeyPair();
    let streamCancelled = false;

    const client = createExternalAgentHttpClient(
      {
        gatewayUrl: 'https://gateway.example.test',
        clientId: 'c1',
        keyId: 'k1',
        privateKeyPem: privateKey,
      },
      {
        fetch: async (input) => {
          const url = String(input);
          if (url.endsWith('/v1/apps/oauth/token')) {
            return new Response(JSON.stringify({ access_token: 'tok-1', expires_in: 300 }), { status: 200 });
          }
          if (url.endsWith('/sessions')) {
            // 100 KiB error body exceeds 64 KiB cap; readHttpError must cancel and fall back cleanly.
            const huge = new Uint8Array(100 * 1024).fill(65);
            return new Response(huge, { status: 502 });
          }
          const encoder = new TextEncoder();
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(encoder.encode('event: session.status_running\ndata: {"session_id":"s1"}\n\n'));
              controller.enqueue(encoder.encode('event: agent.message_delta\ndata: {"session_id":"s1","delta":"hi"}\n\n'));
            },
            cancel() {
              streamCancelled = true;
            },
          });
          return new Response(stream, { status: 200 });
        },
      },
    );

    await expect(client.createSession({ agentId: 'vy', scope: { grantId: 'g1' } })).rejects.toMatchObject({
      name: 'ExternalAgentHttpError',
      status: 502,
    });

    await withAiScope({ orgId: 'org-1', meter: UNMETERED }, async () => {
      for await (const ev of client.sendMessage({
        agentId: 'vy',
        sessionId: 's1',
        scope: { grantId: 'g1' },
        text: 'hello',
        idempotencyKey: 'early-break-1',
      })) {
        expect(ev.type).toBe('session.status_running');
        break;
      }
    });
    expect(streamCancelled).toBe(true);
  });

  it('validates path segments, Idempotency-Key, 32 KiB text cap, 1 MiB SSE output cap, and malformed JSON', async () => {
    const { privateKey } = makeEcKeyPair();
    let mode: 'sse' | 'bad-token-json' | 'bad-api-json' = 'sse';
    const client = createExternalAgentHttpClient(
      {
        gatewayUrl: 'https://gateway.example.test',
        clientId: 'c1',
        keyId: 'k1',
        privateKeyPem: privateKey,
        maxOutputBytes: 128,
      },
      {
        fetch: async (input) => {
          if (String(input).endsWith('/v1/apps/oauth/token')) {
            if (mode === 'bad-token-json') {
              return new Response('not-json', { status: 200 });
            }
            return new Response(JSON.stringify({ access_token: 'tok-1', expires_in: 300 }), { status: 200 });
          }
          if (mode === 'bad-api-json') {
            return new Response('<html>not json</html>', { status: 200 });
          }
          const bigDelta = 'a'.repeat(200);
          return sseResponse([`event: agent.message_delta\ndata: {"session_id":"s1","delta":"${bigDelta}"}\n\n`]);
        },
      },
    );

    for (const badSegment of ['../etc', 'a/b', 'a\\b', 'a?b', 'a#b', 'a\x00b', 'a\nb', 'a\x7fb']) {
      await expect(client.createSession({ agentId: badSegment, scope: { grantId: 'g1' } })).rejects.toThrow(ExternalAgentValidationError);
      expect(() =>
        client.sendMessage({
          agentId: 'vy',
          sessionId: badSegment,
          scope: { grantId: 'g1' },
          text: 'hello',
          idempotencyKey: 'valid-key-1',
        }),
      ).toThrow(ExternalAgentValidationError);
    }

    expect(() =>
      client.sendMessage({
        agentId: 'vy',
        sessionId: 's1',
        scope: { grantId: 'g1' },
        text: 'hello',
        idempotencyKey: 'bad key with spaces',
      }),
    ).toThrow(ExternalAgentValidationError);

    expect(() =>
      client.sendMessage({
        agentId: 'vy',
        sessionId: 's1',
        scope: { grantId: 'g1' },
        text: '',
        idempotencyKey: 'valid-key-1',
      }),
    ).toThrow(ExternalAgentValidationError);

    expect(() =>
      client.sendMessage({
        agentId: 'vy',
        sessionId: 's1',
        scope: { grantId: 'g1' },
        text: 'a'.repeat(32_769),
        idempotencyKey: 'valid-key-1',
      }),
    ).toThrow(ExternalAgentValidationError);

    await expect(
      withAiScope({ orgId: 'org-1', meter: UNMETERED }, async () => {
        for await (const _ev of client.sendMessage({
          agentId: 'vy',
          sessionId: 's1',
          scope: { grantId: 'g1' },
          text: 'hello',
          idempotencyKey: 'valid-key-1',
        })) {
          // should throw on cap
        }
      }),
    ).rejects.toMatchObject({ name: 'ExternalAgentStreamError', code: 'OUTPUT_LIMIT_EXCEEDED' });

    mode = 'bad-token-json';
    await expect(client.createSession({ agentId: 'vy', scope: { grantId: 'g-bad-tok' } })).rejects.toThrow(ExternalAgentHttpError);

    mode = 'bad-api-json';
    await expect(client.createSession({ agentId: 'vy', scope: { grantId: 'g1' } })).rejects.toThrow(ExternalAgentHttpError);
  });

  it('parses session.error, listEvents, and interruptRun with redirect=error', async () => {
    const { privateKey } = makeEcKeyPair();
    const seenUrls: string[] = [];
    const seenRedirects: Array<RequestRedirect | undefined> = [];

    const client = createExternalAgentHttpClient(
      {
        gatewayUrl: 'https://gateway.example.test',
        clientId: 'c1',
        keyId: 'k1',
        privateKeyPem: privateKey,
      },
      {
        fetch: async (input, init) => {
          const url = String(input);
          seenUrls.push(url);
          seenRedirects.push(init?.redirect);
          if (url.endsWith('/v1/apps/oauth/token')) {
            return new Response(JSON.stringify({ access_token: 'tok-1', expires_in: 300 }), { status: 200 });
          }
          if (url.includes('/events')) {
            return new Response(
              JSON.stringify({
                events: [{ type: 'session.error', session_id: 's1', code: 'RUN_FAILED', message: 'boom', retryable: true }],
                next_cursor: 'cur-2',
              }),
              { status: 200 },
            );
          }
          if (url.endsWith('/interrupt')) {
            return new Response(JSON.stringify({ session_id: 's1', interrupted: true, run_id: 'r1' }), { status: 200 });
          }
          return new Response('{}', { status: 404 });
        },
      },
    );

    const page = await client.listEvents({ agentId: 'vy', sessionId: 's1', scope: { grantId: 'g1' }, cursor: 'cur-1', limit: 25 });
    expect(page).toEqual({
      events: [{ type: 'session.error', sessionId: 's1', code: 'RUN_FAILED', message: 'boom', retryable: true }],
      nextCursor: 'cur-2',
    });

    const interrupted = await client.interruptRun({ agentId: 'vy', sessionId: 's1', scope: { grantId: 'g1' }, runId: 'r1' });
    expect(interrupted).toEqual({ sessionId: 's1', interrupted: true, runId: 'r1' });
    expect(seenUrls.some((u) => u.endsWith('/v1/apps/agents/vy/sessions/s1/events?cursor=cur-1&limit=25'))).toBe(true);
    expect(seenUrls.some((u) => u.endsWith('/v1/apps/agents/vy/sessions/s1/interrupt'))).toBe(true);
    expect(seenRedirects.every((r) => r === 'error')).toBe(true);
  });

  it('provides fail-closed no-op default adapters', async () => {
    await expect(NOOP_EXTERNAL_AGENT_CHAT_PORT.createSession({ agentId: 'vy', scope: { grantId: 'g1' } })).rejects.toThrow(ExternalAgentNotConfiguredError);
    await expect(async () => {
      for await (const _ev of NOOP_EXTERNAL_AGENT_CHAT_PORT.sendMessage({
        agentId: 'vy',
        sessionId: 's1',
        scope: { grantId: 'g1' },
        text: 'hi',
        idempotencyKey: 'k1',
      })) {
        // unreachable
      }
    }).rejects.toThrow(ExternalAgentNotConfiguredError);
    await expect(NOOP_EXTERNAL_AGENT_CHAT_PORT.listEvents({ agentId: 'vy', sessionId: 's1', scope: { grantId: 'g1' } })).rejects.toThrow(
      ExternalAgentNotConfiguredError,
    );
    await expect(NOOP_EXTERNAL_AGENT_CHAT_PORT.interruptRun({ agentId: 'vy', sessionId: 's1', scope: { grantId: 'g1' } })).rejects.toThrow(
      ExternalAgentNotConfiguredError,
    );
    NOOP_EXTERNAL_AGENT_CHAT_PORT.close?.();

    await expect(NOOP_AGENT_PROVISIONING_PORT.provisionOrgDefault({ orgId: 'org-1', coworkerKey: 'gm' })).rejects.toThrow(ExternalAgentNotConfiguredError);
    await expect(NOOP_AGENT_PROVISIONING_PORT.setEntitlement({ orgId: 'org-1', coworkerKey: 'gm', status: 'active' })).rejects.toThrow(
      ExternalAgentNotConfiguredError,
    );

    const err = new ExternalAgentHttpError(400, 'bad');
    expect(err.retryable).toBe(false);
    const streamErr = new ExternalAgentStreamError('BAD', 'bad stream');
    expect(streamErr.code).toBe('BAD');
  });

  it('matches real DOS.AI App Chat API wire contract (#12851) across createSession, sendMessage, SSE, listEvents, session.error, and readHttpError', async () => {
    const { privateKey } = makeEcKeyPair();
    const seenBodies: Record<string, unknown> = {};

    const client = createExternalAgentHttpClient(
      {
        gatewayUrl: 'https://gateway.example.test',
        clientId: 'c1',
        keyId: 'k1',
        privateKeyPem: privateKey,
      },
      {
        fetch: async (input, init) => {
          const url = String(input);
          if (url.endsWith('/v1/apps/oauth/token')) {
            return new Response(JSON.stringify({ access_token: 'tok-dosai', expires_in: 300 }), { status: 200 });
          }
          if (url.endsWith('/v1/apps/agents/vy/sessions')) {
            seenBodies.createSession = JSON.parse(String(init?.body ?? ''));
            return new Response(JSON.stringify({ type: 'session', id: 'ses_dosai_1', agent_id: 'vy' }), { status: 201 });
          }
          if (url.endsWith('/v1/apps/agents/vy/sessions/ses_dosai_1/messages')) {
            seenBodies.sendMessage = JSON.parse(String(init?.body ?? ''));
            return sseResponse([
              'event: session.status_running\ndata: {"type":"session.status_running","run_id":"run_42"}\n\n',
              'event: agent.message_delta\ndata: {"type":"agent.message_delta","delta":"Xin "}\n\n',
              'event: agent.message\ndata: {"type":"agent.message","content":[{"type":"text","text":"Xin \u202Echao"},{"type":"text","text":""},{"type":"text","text":"hom nay"}],"run_id":"run_42"}\n\n',
              'event: session.error\ndata: {"type":"session.error","error":{"type":"agent_error"}}\n\n',
              'event: session.status_idle\ndata: {"type":"session.status_idle","run_id":"run_42"}\n\n',
            ]);
          }
          if (url.endsWith('/v1/apps/agents/vy/sessions/ses_dosai_1/events')) {
            return new Response(
              JSON.stringify({
                data: [
                  {
                    type: 'user.message',
                    content: [{ type: 'text', text: 'Chao \u202EVy' }],
                    created_at: '2026-12-25T08:00:00Z',
                  },
                  {
                    type: 'agent.message',
                    content: [
                      { type: 'text', text: 'Chao ban' },
                      { type: 'text', text: 'Toi co the giup gi?' },
                    ],
                    created_at: '2026-12-25T08:00:02Z',
                  },
                ],
                truncated: false,
              }),
              { status: 200 },
            );
          }
          if (url.endsWith('/v1/apps/agents/bad-agent/sessions')) {
            return new Response(
              JSON.stringify({ type: 'error', error: { type: 'invalid_request_error' } }),
              { status: 400, headers: { 'content-type': 'application/json' } },
            );
          }
          return new Response('{}', { status: 404 });
        },
      },
    );

    // 1. createSession sends {} even when title and metadata are passed, and parses { type: 'session', id, agent_id }.
    const session = await client.createSession({
      agentId: 'vy',
      scope: { grantId: 'g1' },
      title: 'Local thread title',
      metadata: { org: 'org-1' },
    });
    expect(seenBodies.createSession).toEqual({});
    expect(session).toEqual({
      sessionId: 'ses_dosai_1',
      agentId: 'vy',
      status: 'active',
    });

    // 2-4, 6. sendMessage sends { type: 'user.message', content: [{ type: 'text', text }] } and parses SSE frames without session_id/message_id, content-part arrays, and nested session.error.
    const events: ExternalAgentStreamEvent[] = [];
    await withAiScope({ orgId: 'org-1', meter: UNMETERED }, async () => {
      for await (const ev of client.sendMessage({
        agentId: 'vy',
        sessionId: 'ses_dosai_1',
        scope: { grantId: 'g1' },
        text: 'Xin chao Vy',
        idempotencyKey: 'dosai-msg-1',
      })) {
        events.push(ev);
      }
    });
    expect(seenBodies.sendMessage).toEqual({
      type: 'user.message',
      content: [{ type: 'text', text: 'Xin chao Vy' }],
    });
    expect(events).toEqual([
      { type: 'session.status_running', sessionId: 'ses_dosai_1', runId: 'run_42' },
      { type: 'agent.message_delta', sessionId: 'ses_dosai_1', delta: 'Xin ' },
      {
        type: 'agent.message',
        sessionId: 'ses_dosai_1',
        messageId: 'msg_run_42_3',
        role: 'assistant',
        text: 'Xin chao\n\nhom nay',
        runId: 'run_42',
      },
      {
        type: 'session.error',
        sessionId: 'ses_dosai_1',
        code: 'agent_error',
        message: 'agent_error',
      },
      { type: 'session.status_idle', sessionId: 'ses_dosai_1', runId: 'run_42' },
    ]);

    // 5. listEvents reads { data: [...], truncated: false } with user.message and agent.message content arrays and deterministic hist_<idx> ids.
    const page = await client.listEvents({ agentId: 'vy', sessionId: 'ses_dosai_1', scope: { grantId: 'g1' } });
    expect(page).toEqual({
      events: [
        {
          type: 'agent.message',
          sessionId: 'ses_dosai_1',
          messageId: 'hist_0',
          role: 'user',
          text: 'Chao Vy',
          createdAt: '2026-12-25T08:00:00Z',
        },
        {
          type: 'agent.message',
          sessionId: 'ses_dosai_1',
          messageId: 'hist_1',
          role: 'assistant',
          text: 'Chao ban\n\nToi co the giup gi?',
          createdAt: '2026-12-25T08:00:02Z',
        },
      ],
      nextCursor: null,
    });

    // 7. readHttpError extracts nested error.type into errorCode.
    await expect(client.createSession({ agentId: 'bad-agent', scope: { grantId: 'g1' } })).rejects.toMatchObject({
      name: 'ExternalAgentHttpError',
      status: 400,
      errorCode: 'invalid_request_error',
    });

    // Standalone parseExternalAgentStreamEvent still enforces required session_id and message_id when no fallbacks are given.
    expect(() => parseExternalAgentStreamEvent({ type: 'session.status_running' })).toThrow(ExternalAgentStreamError);
    expect(() =>
      parseExternalAgentStreamEvent({ type: 'agent.message', session_id: 's1', content: [{ type: 'text', text: 'hi' }] }),
    ).toThrow(ExternalAgentStreamError);
    // Empty text content part is accepted as '', while array without any text part is rejected.
    expect(
      parseExternalAgentStreamEvent(
        { type: 'agent.message', content: [{ type: 'text', text: '' }] },
        undefined,
        undefined,
        's1',
        'm1',
      ),
    ).toEqual({
      type: 'agent.message',
      sessionId: 's1',
      messageId: 'm1',
      role: 'assistant',
      text: '',
    });
    expect(() =>
      parseExternalAgentStreamEvent(
        { type: 'agent.message', content: [{ type: 'image', url: 'https://example.test/a.png' }] },
        undefined,
        undefined,
        's1',
        'm1',
      ),
    ).toThrow(ExternalAgentStreamError);
  });
});

describe('tool trace events (#13586)', () => {
  const parse = (raw: Record<string, unknown>) => parseExternalAgentStreamEvent({ session_id: 's1', ...raw });
  const TASK_ID = '01950000-0000-7000-8000-0000000000aa';

  it('keeps the label, status, duration, summary, connector and references, and never the raw input or output', () => {
    expect(parse({ type: 'agent.tool_call', tool_call_id: 'c1', name: 'tasks.list', input: { password: 'hunter2' } })).toEqual({
      type: 'agent.tool_call',
      sessionId: 's1',
      toolCallId: 'c1',
      tool: 'tasks.list',
    });
    const result = parse({
      type: 'agent.tool_result',
      tool_call_id: 'c1',
      is_error: true,
      duration_ms: 1200.4,
      summary: 'Two\n open\u202e tasks',
      output: 'hunter2',
      missing_connector: 'gmail',
      refs: [
        { type: 'task', id: TASK_ID.toUpperCase() },
        { type: 'task', id: TASK_ID },
        { type: 'invoice', id: TASK_ID },
        { type: 'proposal', id: '../../evil' },
        null,
      ],
    });
    expect(result).toEqual({
      type: 'agent.tool_result',
      sessionId: 's1',
      toolCallId: 'c1',
      status: 'error',
      durationMs: 1200,
      summary: 'Two open tasks',
      missingConnector: 'gmail',
      refs: [{ type: 'task', id: TASK_ID }],
    });
    expect(JSON.stringify(result)).not.toContain('hunter2');
  });

  it('fills a malformed tool event with defaults instead of breaking the reply', () => {
    expect(parse({ type: 'agent.tool_call' })).toMatchObject({ toolCallId: 'tool', tool: 'tool' });
    expect(parse({ type: 'agent.tool_result', event_id: 'e9', duration_ms: -1, missing_connector: 'https://evil.test', refs: 'x' })).toEqual({
      type: 'agent.tool_result',
      sessionId: 's1',
      toolCallId: 'e9',
      eventId: 'e9',
      status: 'ok',
    });
    // First-party Vy has automatic server-side org context (#13553): ludy_mcp must be dropped by the allowlist.
    expect(parse({ type: 'agent.tool_result', tool_call_id: 'c3', missing_connector: 'ludy_mcp' })).toEqual({
      type: 'agent.tool_result',
      sessionId: 's1',
      toolCallId: 'c3',
      status: 'ok',
    });
  });

  it('bounds a long label and summary, leaving the display cut to the relay that blanks secrets first', () => {
    const event = parse({ type: 'agent.tool_result', id: 'c2', tool: 'a'.repeat(5000), summary: 'b'.repeat(5000) });
    expect(event).toMatchObject({ tool: 'a'.repeat(2048), summary: 'b'.repeat(2048) });
  });
});

describe('createAgentProvisioningHttpClient optional wake metadata (#13531)', () => {
  it('parses optional snake_case and camelCase wake_url / wake_secret on active provisioning responses', async () => {
    const { privateKey } = makeEcKeyPair();
    const snakeVal = 'test-snake-wake-value-0001';
    const camelVal = 'test-camel-wake-value-0002';
    const pendingVal = 'test-pending-wake-value-0003';
    const badVal = 'test-bad\r\nwake-value-0004';
    const responses = [
      {
        agent_id: 'agent-snake-1',
        grant_id: '11111111-1111-4111-8111-111111111111',
        status: 'active',
        wake_url: 'https://wake.dosclaw.example/hooks/vy',
        wake_secret: snakeVal,
      },
      {
        agent_id: 'agent-camel-2',
        grant_id: '22222222-2222-4222-8222-222222222222',
        status: 'active',
        wakeUrl: 'https://wake.dosclaw.example/hooks/ly',
        wakeSecret: camelVal,
      },
      {
        agent_id: 'agent-no-wake-3',
        grant_id: '33333333-3333-4333-8333-333333333333',
        status: 'active',
      },
      {
        agent_id: 'agent-pending-4',
        status: 'pending',
        wake_url: 'https://wake.dosclaw.example/hooks/pending',
        wake_secret: pendingVal,
      },
      {
        agent_id: 'agent-bad-wake-5',
        grant_id: '55555555-5555-4555-8555-555555555555',
        status: 'active',
        wake_url: 'https://wake.dosclaw.example/hooks/bad\nline',
        wake_secret: badVal,
      },
      {
        agent_id: 'agent-entitle-6',
        grant_id: '66666666-6666-4666-8666-666666666666',
        status: 'active',
        wake_url: 'https://wake.dosclaw.example/hooks/entitle',
        wake_secret: snakeVal,
      },
    ];
    let idx = 0;

    const client = createAgentProvisioningHttpClient(
      {
        gatewayUrl: 'https://gateway.example.test',
        clientId: 'c1',
        keyId: 'k1',
        privateKeyPem: privateKey,
      },
      {
        fetch: async (input) => {
          const url = String(input);
          if (url.endsWith('/v1/apps/oauth/token')) {
            return new Response(JSON.stringify({ access_token: 'tok-prov', expires_in: 300 }), { status: 200 });
          }
          const body = responses[idx++];
          return new Response(JSON.stringify(body), { status: 200 });
        },
      },
    );

    const snake = await client.provisionOrgDefault({ orgId: 'org-1', coworkerKey: 'gm' });
    expect(snake).toEqual({
      externalAgentId: 'agent-snake-1',
      externalGrantId: '11111111-1111-4111-8111-111111111111',
      status: 'active',
      wakeUrl: 'https://wake.dosclaw.example/hooks/vy',
      wakeSecret: snakeVal,
    });

    const camel = await client.provisionOrgDefault({ orgId: 'org-2', coworkerKey: 'finance' });
    expect(camel).toEqual({
      externalAgentId: 'agent-camel-2',
      externalGrantId: '22222222-2222-4222-8222-222222222222',
      status: 'active',
      wakeUrl: 'https://wake.dosclaw.example/hooks/ly',
      wakeSecret: camelVal,
    });

    const noWake = await client.provisionOrgDefault({ orgId: 'org-3', coworkerKey: 'sales' });
    expect(noWake).toEqual({
      externalAgentId: 'agent-no-wake-3',
      externalGrantId: '33333333-3333-4333-8333-333333333333',
      status: 'active',
    });

    const pending = await client.provisionOrgDefault({ orgId: 'org-4', coworkerKey: 'marketing' });
    expect(pending).toEqual({
      externalAgentId: 'agent-pending-4',
      externalGrantId: null,
      status: 'active',
    });

    const badWake = await client.provisionOrgDefault({ orgId: 'org-5', coworkerKey: 'gm' });
    expect(badWake).toEqual({
      externalAgentId: 'agent-bad-wake-5',
      externalGrantId: '55555555-5555-4555-8555-555555555555',
      status: 'active',
    });

    const entitled = await client.setEntitlement({ orgId: 'org-6', coworkerKey: 'finance', status: 'active' });
    expect(entitled).toEqual({
      orgId: 'org-6',
      coworkerKey: 'finance',
      status: 'active',
      externalAgentId: 'agent-entitle-6',
      externalGrantId: '66666666-6666-4666-8666-666666666666',
      wakeUrl: 'https://wake.dosclaw.example/hooks/entitle',
      wakeSecret: snakeVal,
    });
  });
});
