// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for external agent ports, RFC 7523 ES256 client assertion JWTs, OAuth token caching, SSE stream parsing,
// AI meter enforcement, input validation, URL safety guards, and no-op defaults (#5681, #5673).
import { generateKeyPairSync, verify } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  AiBudgetExhaustedError,
  AiMeterMissingError,
  ExternalAgentHttpError,
  ExternalAgentNotConfiguredError,
  ExternalAgentStreamError,
  ExternalAgentValidationError,
  NOOP_AGENT_PROVISIONING_PORT,
  NOOP_EXTERNAL_AGENT_CHAT_PORT,
  UNMETERED,
  buildClientAssertionJwt,
  createExternalAgentHttpClient,
  parseExternalAgentEnv,
  withAiScope,
  type AiCall,
  type AiMeter,
  type AiUsage,
  type ExternalAgentStreamEvent,
} from '../src/index.ts';

function makeEcKeyPair() {
  return generateKeyPairSync('ec', {
    namedCurve: 'P-256',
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

  it('supports AGENT_GATEWAY_PRIVATE_KEY_FILE and escaped newlines in PEM, and rejects non-EC keys', () => {
    const { privateKey } = makeEcKeyPair();
    const rsa = makeRsaKeyPair();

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

    expect(() =>
      parseExternalAgentEnv({
        AGENT_GATEWAY_URL: 'https://gateway.example.test',
        AGENT_GATEWAY_CLIENT_ID: 'client-1',
        AGENT_GATEWAY_KEY_ID: 'kid-1',
        AGENT_GATEWAY_PRIVATE_KEY_PEM: rsa.privateKey,
      }),
    ).toThrow(ExternalAgentValidationError);
  });
});

describe('buildClientAssertionJwt', () => {
  it('creates a valid RFC 7523 ES256 JWT with 64-byte IEEE P1363 signature', () => {
    const { privateKey, publicKey } = makeEcKeyPair();
    const cfg = parseExternalAgentEnv({
      AGENT_GATEWAY_URL: 'https://gateway.example.test',
      AGENT_GATEWAY_CLIENT_ID: 'ludy-cloud',
      AGENT_GATEWAY_KEY_ID: 'key-2026-12',
      AGENT_GATEWAY_PRIVATE_KEY_PEM: privateKey,
    })!;

    let capturedBody = '';
    const fetchFake: typeof fetch = async (input, init) => {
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

    return client
      .createSession({ agentId: 'vy', scope: { grantId: 'grant-1', memberId: 'user-1', subOrgId: 'org-1' } })
      .then((session) => {
        expect(session.sessionId).toBe('sess-1');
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
  });

  it('produces verifiable signatures directly via buildClientAssertionJwt', async () => {
    const { privateKey, publicKey } = makeEcKeyPair();
    const { createPrivateKey } = await import('node:crypto');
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
  });
});

describe('createExternalAgentHttpClient', () => {
  it('caches tokens per (grantId, memberId, subOrgId) and refreshes 30s before expiry', async () => {
    const { privateKey } = makeEcKeyPair();
    let nowMs = 1_700_000_000_000;
    let tokenCalls = 0;
    const authHeaders: string[] = [];

    const fetchFake: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith('/v1/apps/oauth/token')) {
        tokenCalls += 1;
        return new Response(JSON.stringify({ access_token: `tok-${tokenCalls}`, expires_in: 100 }), { status: 200 });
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

    // Different member uses a distinct cached token.
    await client.createSession({ agentId: 'vy', scope: scopeB });
    expect(tokenCalls).toBe(2);

    // Within 30s of expiry (100s - 30s = 70s), scopeA refreshes.
    nowMs += 70_000;
    await client.createSession({ agentId: 'vy', scope: scopeA });
    expect(tokenCalls).toBe(3);
    expect(authHeaders).toEqual(['Bearer tok-1', 'Bearer tok-1', 'Bearer tok-2', 'Bearer tok-3']);
  });

  it('streams SSE events across chunk boundaries, handles keepalives, and enforces AI meter', async () => {
    const { privateKey } = makeEcKeyPair();
    const recorded: Array<{ call: AiCall; usage: AiUsage }> = [];
    const admitted: AiCall[] = [];

    const fetchFake: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith('/v1/apps/oauth/token')) {
        return new Response(JSON.stringify({ access_token: 'tok-sse', expires_in: 300 }), { status: 200 });
      }
      expect(url).toBe('https://gateway.example.test/v1/apps/agents/vy/sessions/sess-1/messages');
      const headers = new Headers(init?.headers);
      expect(headers.get('idempotency-key')).toBe('msg-123');
      expect(headers.get('authorization')).toBe('Bearer tok-sse');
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

    // Outside withAiScope, sendMessage fails closed with AiMeterMissingError.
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
    expect(admitted[0]?.feature).toBe('kernel.coworker_chat');
    expect(admitted[0]?.module).toBe('kernel');
    expect(recorded).toHaveLength(1);
    expect(recorded[0]?.usage).toEqual({ inputTokens: 12, outputTokens: 7 });
  });

  it('releases AI meter reservation on HTTP error and rejects when budget is exhausted', async () => {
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
          return new Response(JSON.stringify({ code: 'UPSTREAM_DOWN', message: 'busy' }), {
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
    // Token exchange ran before metered() or no message call ran; token was exchanged once, message blocked at admit().
    expect(fetchCalls).toBe(1);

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
    ).rejects.toMatchObject({ name: 'ExternalAgentHttpError', status: 503, retryable: true, retryAfterMs: 5000, errorCode: 'UPSTREAM_DOWN' });
    expect(released).toBe(1);
  });

  it('validates Idempotency-Key, 32 KiB text cap, and 1 MiB SSE output cap', async () => {
    const { privateKey } = makeEcKeyPair();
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
            return new Response(JSON.stringify({ access_token: 'tok-1', expires_in: 300 }), { status: 200 });
          }
          const bigDelta = 'a'.repeat(200);
          return sseResponse([`event: agent.message_delta\ndata: {"session_id":"s1","delta":"${bigDelta}"}\n\n`]);
        },
      },
    );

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
  });

  it('parses session.error, listEvents, and interruptRun', async () => {
    const { privateKey } = makeEcKeyPair();
    const seenUrls: string[] = [];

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
          seenUrls.push(url);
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
});
