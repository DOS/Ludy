// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for fail-closed MCP and OAuth rate-limiter error handling (#3978).

import { createHash } from 'node:crypto';
import { Hono } from 'hono';
import { PostgresQueryCompiler } from 'kysely';
import { describe, expect, it } from 'vitest';
import type { Runtime } from '@ludy/kernel-runtime';
import type { Config } from '../src/config.ts';
import { createDbMcpRateLimiter, mountMcp, mountOauthProvider, type McpRateBucket, type McpRateLimiter } from '../src/mcp-endpoint.ts';
import type { OauthServer } from '../src/oauth-server.ts';

function stubOauth(calls: { callback: number }): OauthServer {
  return {
    issuer: 'https://api.example.test',
    resource: 'https://api.example.test/mcp',
    provider: {
      callback: () => () => {
        calls.callback += 1;
      },
      interactionDetails: async () => null,
      interactionResult: async () => '',
      Client: { find: async () => null },
    },
    verifyAccessToken: async () => ({
      grantId: '11111111-1111-4111-8111-111111111111',
      clientId: 'client-1',
      orgId: '22222222-2222-4222-8222-222222222222',
      userId: '33333333-3333-4333-8333-333333333333',
      scopes: ['ludy.read'],
    }),
  } as unknown as OauthServer;
}

const compiler = new PostgresQueryCompiler();

function stubRuntime(auditCalls: string[]): Runtime {
  const executor = {
    transformQuery: (node: unknown) => node,
    compileQuery: (node: unknown, queryId: unknown) => compiler.compileQuery(node as never, queryId as never),
    executeQuery: async (compiled: { sql: string }) => {
      if (compiled.sql.includes('mcp_grant_verify')) {
        return { rows: [{ org_id: '22222222-2222-4222-8222-222222222222', user_id: '33333333-3333-4333-8333-333333333333', scopes: ['ludy.read'], client_name: 'Mock' }] };
      }
      if (compiled.sql.includes('mcp_grant_kind')) {
        return { rows: [{ kind: 'company' }] };
      }
      if (compiled.sql.includes('mcp_call_audit')) {
        auditCalls.push(compiled.sql);
        return { rows: [] };
      }
      return { rows: [] };
    },
    withPlugins: () => executor,
    withPlugin: () => executor,
    withoutPlugins: () => executor,
  };
  const fakeDb = { getExecutor: () => executor };
  return {
    orgless: async (fn: (db: unknown) => Promise<unknown>) => fn(fakeDb),
    effectiveModules: async () => ['core'],
  } as unknown as Runtime;
}

const minimalConfig = {
  PUBLIC_URL: 'https://api.example.test',
  MCP_ALLOWED_ORIGINS: 'https://allowed.example.test',
  AUTH_ALLOWED_EMAILS: [],
  MCP_GRANT_PER_MINUTE: 60,
  MCP_GRANT_CONCURRENCY: 4,
  MCP_GRANT_DAILY_ROWS: 2000,
  MCP_GRANT_WRITES_PER_MINUTE: 10,
} as unknown as Config;

describe('MCP and OAuth rate limit fail-closed unit behavior (#3978)', () => {
  it('createDbMcpRateLimiter domain-separates hashes by bucket and fails when DB returns no row', async () => {
    const seen: Array<{ sql: string; parameters: readonly unknown[] }> = [];
    let nextRows: unknown[] = [{ allowed: false, retry_after_seconds: 17 }];
    const executor = {
      transformQuery: (node: unknown) => node,
      compileQuery: (node: unknown, queryId: unknown) => compiler.compileQuery(node as never, queryId as never),
      executeQuery: async (compiled: { sql: string; parameters: readonly unknown[] }) => {
        seen.push({ sql: compiled.sql, parameters: compiled.parameters });
        return { rows: nextRows };
      },
      withPlugins: () => executor,
      withPlugin: () => executor,
      withoutPlugins: () => executor,
    };
    const limiter = createDbMcpRateLimiter({ orgless: async (fn) => fn({ getExecutor: () => executor } as never) });
    const rawKey = '203.0.113.42';
    const decision = await limiter.take('oauth_addr', rawKey, 300, 60);
    expect(decision).toEqual({ allowed: false, retryAfterSeconds: 17 });
    expect(seen).toHaveLength(1);
    expect(seen[0]!.sql).toContain('mcp_rate_limit_take');
    const oauthHash = createHash('sha256').update(`oauth_addr:${rawKey}`, 'utf8').digest('hex');
    expect(seen[0]!.parameters).toEqual(['oauth_addr', oauthHash, 300, 60]);
    expect(seen[0]!.parameters).not.toContain(rawKey);
    expect(seen[0]!.parameters).not.toContain(createHash('sha256').update(rawKey, 'utf8').digest('hex'));

    nextRows = [{ allowed: true, retry_after_seconds: null }];
    await limiter.take('mcp_addr', rawKey, 300, 60);
    expect(seen).toHaveLength(2);
    const mcpHash = createHash('sha256').update(`mcp_addr:${rawKey}`, 'utf8').digest('hex');
    expect(seen[1]!.parameters).toEqual(['mcp_addr', mcpHash, 300, 60]);
    expect(mcpHash).not.toBe(oauthHash);

    nextRows = [];
    await expect(limiter.take('oauth_addr', rawKey, 300, 60)).rejects.toThrow('MCP_RATE_LIMIT_EMPTY_RESULT');
  });

  it('fails closed with 503 when /oauth/* limiters error without calling provider', async () => {
    const cases: McpRateBucket[] = ['oauth_addr', 'oauth_register_addr', 'oauth_register_global'];
    for (const failingBucket of cases) {
      const app = new Hono();
      const calls = { callback: 0 };
      const rateLimit: McpRateLimiter = {
        take: async (bucket) => {
          if (bucket === failingBucket) throw new Error('db unavailable');
          return { allowed: true, retryAfterSeconds: 0 };
        },
      };
      mountOauthProvider(app, {
        oauth: stubOauth(calls),
        runtime: stubRuntime([]),
        clientKey: () => '203.0.113.1',
        registerPerMinute: 10,
        registerGlobalPerMinute: 120,
        allowedOrigins: ['https://allowed.example.test'],
        rateLimit,
      });

      const res = await app.request('https://api.example.test/oauth/register', {
        method: 'POST',
        headers: { origin: 'https://allowed.example.test', 'content-type': 'application/json' },
        body: '{}',
      });
      expect(res.status, failingBucket).toBe(503);
      expect(res.headers.get('retry-after')).toBe('1');
      expect(res.headers.get('x-content-type-options')).toBe('nosniff');
      expect(res.headers.get('access-control-allow-origin')).toBe('https://allowed.example.test');
      expect(await res.json()).toEqual({ error: 'temporarily_unavailable', error_description: 'Service temporarily unavailable, try again later' });
      expect(calls.callback).toBe(0);
    }
  });

  it('fails closed with 503 when /oauth/pairing/redeem limiter errors', async () => {
    const app = new Hono();
    const rateLimit: McpRateLimiter = {
      take: async (bucket) => {
        if (bucket === 'oauth_pairing_addr') throw new Error('db unavailable');
        return { allowed: true, retryAfterSeconds: 0 };
      },
    };
    mountOauthProvider(app, {
      oauth: stubOauth({ callback: 0 }),
      runtime: stubRuntime([]),
      clientKey: () => '203.0.113.1',
      registerPerMinute: 10,
      registerGlobalPerMinute: 120,
      allowedOrigins: [],
      rateLimit,
    });

    const res = await app.request('https://api.example.test/oauth/pairing/redeem', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: 'ABCD-EFGH-JKLM' }),
    });
    expect(res.status).toBe(503);
    expect(res.headers.get('retry-after')).toBe('1');
    expect(await res.json()).toEqual({ error: 'temporarily_unavailable', error_description: 'Service temporarily unavailable, try again later' });
  });

  it('fails closed with 503 when mcp_addr or mcp_grant limiter errors', async () => {
    for (const failingBucket of ['mcp_addr', 'mcp_grant'] as const) {
      const app = new Hono();
      const auditCalls: string[] = [];
      const rateLimit: McpRateLimiter = {
        take: async (bucket) => {
          if (bucket === failingBucket) throw new Error('db unavailable');
          return { allowed: true, retryAfterSeconds: 0 };
        },
      };
      mountMcp(app, {
        config: minimalConfig,
        runtime: stubRuntime(auditCalls),
        oauth: stubOauth({ callback: 0 }),
        authenticate: async () => {
          throw new Error('unused');
        },
        clientKey: () => '203.0.113.1',
        serverVersion: 'test',
        rateLimit,
      });

      const res = await app.request('https://api.example.test/mcp', {
        method: 'POST',
        headers: { authorization: 'Bearer test-token', 'content-type': 'application/json' },
        body: '{}',
      });
      expect(res.status, failingBucket).toBe(503);
      expect(res.headers.get('retry-after')).toBe('1');
      expect(res.headers.get('cache-control')).toBe('no-store');
      expect(await res.json()).toEqual({ error: 'temporarily_unavailable', error_description: 'Service temporarily unavailable, try again later' });
      expect(auditCalls).toEqual([]);
    }
  });

  it('returns 429 and skips refusal audit if mcp_refusal_audit errors after mcp_grant refuses', async () => {
    const app = new Hono();
    const auditCalls: string[] = [];
    const rateLimit: McpRateLimiter = {
      take: async (bucket) => {
        if (bucket === 'mcp_grant') return { allowed: false, retryAfterSeconds: 12 };
        if (bucket === 'mcp_refusal_audit') throw new Error('db unavailable');
        return { allowed: true, retryAfterSeconds: 0 };
      },
    };
    mountMcp(app, {
      config: minimalConfig,
      runtime: stubRuntime(auditCalls),
      oauth: stubOauth({ callback: 0 }),
      authenticate: async () => {
        throw new Error('unused');
      },
      clientKey: () => '203.0.113.1',
      serverVersion: 'test',
      rateLimit,
    });

    const res = await app.request('https://api.example.test/mcp', {
      method: 'POST',
      headers: { authorization: 'Bearer test-token', 'content-type': 'application/json' },
      body: '{}',
    });
    expect(res.status).toBe(429);
    expect(res.headers.get('retry-after')).toBe('12');
    expect(auditCalls).toEqual([]);
  });

  it('short-circuits /oauth/* OPTIONS, invalid subpaths, unsupported methods, and oversized bodies without touching DB rate limits', async () => {
    const app = new Hono();
    const calls = { callback: 0 };
    const takeCalls: McpRateBucket[] = [];
    let orglessCalls = 0;
    const rateLimit: McpRateLimiter = {
      take: async (bucket) => {
        takeCalls.push(bucket);
        return { allowed: true, retryAfterSeconds: 0 };
      },
    };
    mountOauthProvider(app, {
      oauth: stubOauth(calls),
      runtime: {
        orgless: async () => {
          orglessCalls += 1;
          return { rows: [] };
        },
      } as unknown as Runtime,
      clientKey: () => '203.0.113.1',
      registerPerMinute: 10,
      registerGlobalPerMinute: 120,
      allowedOrigins: ['https://allowed.example.test'],
      rateLimit,
    });

    const preflight = await app.request('https://api.example.test/oauth/token', {
      method: 'OPTIONS',
      headers: { origin: 'https://allowed.example.test', 'access-control-request-method': 'POST' },
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get('access-control-allow-origin')).toBe('https://allowed.example.test');
    expect(preflight.headers.get('x-content-type-options')).toBe('nosniff');

    const badPath = await app.request('https://api.example.test/oauth/does-not-exist', { method: 'GET' });
    expect(badPath.status).toBe(404);
    expect(badPath.headers.get('x-content-type-options')).toBe('nosniff');

    const badResume = await app.request('https://api.example.test/oauth/authorize/a/b', { method: 'GET' });
    expect(badResume.status).toBe(404);

    const badPreflight = await app.request('https://api.example.test/oauth/does-not-exist', { method: 'OPTIONS' });
    expect(badPreflight.status).toBe(404);

    const wrongMethod = await app.request('https://api.example.test/oauth/token', { method: 'GET' });
    expect(wrongMethod.status).toBe(405);
    expect(wrongMethod.headers.get('allow')).toContain('POST');

    const postAuthorize = await app.request('https://api.example.test/oauth/authorize', { method: 'POST' });
    expect(postAuthorize.status).toBe(405);
    expect(postAuthorize.headers.get('allow')).toBe('GET, HEAD, OPTIONS');

    const postClientReg = await app.request('https://api.example.test/oauth/register/client-1', { method: 'POST' });
    expect(postClientReg.status).toBe(405);

    for (const method of ['GET', 'HEAD'] as const) {
      const noAuth = await app.request('https://api.example.test/oauth/register/client-1', { method });
      expect(noAuth.status).toBe(401);
      expect(noAuth.headers.get('www-authenticate')).toBe('Bearer');
      expect(noAuth.headers.get('x-content-type-options')).toBe('nosniff');
    }

    const tooLarge = await app.request('https://api.example.test/oauth/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'content-length': String(100_000) },
      body: '{}',
    });
    expect(tooLarge.status).toBe(413);

    const pairingTooLarge = await app.request('https://api.example.test/oauth/pairing/redeem', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'content-length': '2048' },
      body: JSON.stringify({ code: 'ABCD-EFGH-JKLM' }),
    });
    expect(pairingTooLarge.status).toBe(413);

    expect(takeCalls).toEqual([]);
    expect(orglessCalls).toBe(0);
    expect(calls.callback).toBe(0);

    const withAuth = await app.request(
      'https://api.example.test/oauth/register/client-1',
      { method: 'GET', headers: { authorization: 'Bearer reg-access-token' } },
      { incoming: {}, outgoing: { setHeader: () => {}, once: () => {}, statusCode: 200 } },
    );
    expect(withAuth.status).toBe(200);
    expect(takeCalls).toEqual(['oauth_addr']);
    expect(calls.callback).toBe(1);
  });

  it('short-circuits POST /mcp without Bearer, malformed tokens, and negative-cached pairing tokens with 0 DB calls', async () => {
    const app = new Hono();
    let clock = 1_000_000;
    let clientIp = '203.0.113.10';
    const takeCalls: McpRateBucket[] = [];
    let orglessCalls = 0;
    const rateLimit: McpRateLimiter = {
      take: async (bucket) => {
        takeCalls.push(bucket);
        return { allowed: true, retryAfterSeconds: 0 };
      },
    };
    const oauth = {
      ...stubOauth({ callback: 0 }),
      verifyAccessToken: async (token: string) => (token === 'valid-jwt' ? {
        grantId: '11111111-1111-4111-8111-111111111111',
        clientId: 'client-1',
        orgId: '22222222-2222-4222-8222-222222222222',
        userId: '33333333-3333-4333-8333-333333333333',
        scopes: ['ludy.read'],
      } : null),
    } as unknown as OauthServer;

    mountMcp(app, {
      config: minimalConfig,
      runtime: {
        orgless: async () => {
          orglessCalls += 1;
          return { rows: [] };
        },
        effectiveModules: async () => ['core'],
      } as unknown as Runtime,
      oauth,
      authenticate: async () => {
        throw new Error('unused');
      },
      clientKey: () => clientIp,
      serverVersion: 'test',
      rateLimit,
      now: () => clock,
    });

    for (const headers of [
      { 'content-type': 'application/json' },
      { authorization: 'Basic dXNlcjpwYXNz', 'content-type': 'application/json' },
      { authorization: 'Bearer   ', 'content-type': 'application/json' },
    ]) {
      const res = await app.request('https://api.example.test/mcp', { method: 'POST', headers, body: '{}' });
      expect(res.status).toBe(401);
      expect(res.headers.get('www-authenticate')).toContain('resource_metadata=');
    }

    for (const badToken of ['not-a-jwt', 'lpt_short', 'x'.repeat(5000)]) {
      const res = await app.request('https://api.example.test/mcp', {
        method: 'POST',
        headers: { authorization: `Bearer ${badToken}`, 'content-type': 'application/json' },
        body: '{}',
      });
      expect(res.status).toBe(401);
      expect(res.headers.get('www-authenticate')).toContain('error="invalid_token"');
    }
    expect(takeCalls).toEqual([]);
    expect(orglessCalls).toBe(0);

    // Unknown well-formed pairing token hits DB once, then is negatively cached across IPs until TTL expires.
    const unknownPairing = `lpt_${'A'.repeat(43)}`;
    const first = await app.request('https://api.example.test/mcp', {
      method: 'POST',
      headers: { authorization: `Bearer ${unknownPairing}`, 'content-type': 'application/json' },
      body: '{}',
    });
    expect(first.status).toBe(401);
    expect(takeCalls).toEqual(['mcp_addr']);
    expect(orglessCalls).toBe(1);

    clientIp = '203.0.113.11';
    const cached = await app.request('https://api.example.test/mcp', {
      method: 'POST',
      headers: { authorization: `Bearer ${unknownPairing}`, 'content-type': 'application/json' },
      body: '{}',
    });
    expect(cached.status).toBe(401);
    expect(takeCalls).toEqual(['mcp_addr']);
    expect(orglessCalls).toBe(1);

    clock += 16_000;
    const afterTtl = await app.request('https://api.example.test/mcp', {
      method: 'POST',
      headers: { authorization: `Bearer ${unknownPairing}`, 'content-type': 'application/json' },
      body: '{}',
    });
    expect(afterTtl.status).toBe(401);
    expect(takeCalls).toEqual(['mcp_addr', 'mcp_addr']);
    expect(orglessCalls).toBe(2);
  });

  it('caches 429 cooldowns per replica, recovers after retryAfterSeconds, and bounds cache memory under floods', async () => {
    let clock = 5_000_000;
    let oauthIp = '198.51.100.1';
    let oauthAllowed = false;
    const oauthTakes: Array<{ bucket: McpRateBucket; key: string }> = [];
    const oauthApp = new Hono();
    mountOauthProvider(oauthApp, {
      oauth: stubOauth({ callback: 0 }),
      runtime: stubRuntime([]),
      clientKey: () => oauthIp,
      registerPerMinute: 10,
      registerGlobalPerMinute: 120,
      allowedOrigins: [],
      now: () => clock,
      rateLimit: {
        take: async (bucket, key) => {
          oauthTakes.push({ bucket, key });
          return oauthAllowed ? { allowed: true, retryAfterSeconds: 0 } : { allowed: false, retryAfterSeconds: 12 };
        },
      },
    });

    const o1 = await oauthApp.request('https://api.example.test/oauth/pairing/redeem', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: 'ABCD-EFGH-JKLM' }),
    });
    expect(o1.status).toBe(429);
    expect(o1.headers.get('retry-after')).toBe('12');
    expect(oauthTakes).toHaveLength(1);

    clock += 5_000;
    const o2 = await oauthApp.request('https://api.example.test/oauth/pairing/redeem', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: 'ABCD-EFGH-JKLM' }),
    });
    expect(o2.status).toBe(429);
    expect(o2.headers.get('retry-after')).toBe('7');
    expect(oauthTakes).toHaveLength(1);

    clock += 8_000;
    oauthAllowed = true;
    const o3 = await oauthApp.request('https://api.example.test/oauth/pairing/redeem', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: 'ABCD-EFGH-JKLM' }),
    });
    expect(o3.status).toBe(400);
    expect(oauthTakes).toHaveLength(3);

    // Spray > 10,000 unique keys to verify bounded cooldown eviction never throws or grows unbounded.
    oauthAllowed = false;
    for (let i = 0; i < 10_050; i += 1) {
      oauthIp = `10.0.${Math.floor(i / 255)}.${i % 255}`;
      const res = await oauthApp.request('https://api.example.test/oauth/token', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: 'grant_type=authorization_code',
      });
      expect(res.status).toBe(429);
    }

    // Grant 429 cooldown on /mcp avoids mcp_addr and DB grant checks across IPs until retryAfterSeconds passes.
    let mcpIp = '198.51.100.20';
    let grantAllowed = false;
    const mcpTakes: McpRateBucket[] = [];
    let orglessCalls = 0;
    const mcpApp = new Hono();
    const baseRuntime = stubRuntime([]);
    mountMcp(mcpApp, {
      config: minimalConfig,
      runtime: {
        ...baseRuntime,
        orgless: async (fn: (db: unknown) => Promise<unknown>) => {
          orglessCalls += 1;
          return baseRuntime.orgless(fn);
        },
        query: async () => ({ orgName: 'Test', clientName: 'Mock', scopes: ['ludy.read'] }),
      } as unknown as Runtime,
      oauth: stubOauth({ callback: 0 }),
      authenticate: async () => {
        throw new Error('unused');
      },
      clientKey: () => mcpIp,
      serverVersion: 'test',
      now: () => clock,
      rateLimit: {
        take: async (bucket) => {
          mcpTakes.push(bucket);
          if (bucket === 'mcp_grant' && !grantAllowed) return { allowed: false, retryAfterSeconds: 15 };
          return { allowed: true, retryAfterSeconds: 0 };
        },
      },
    });

    const m1 = await mcpApp.request('https://api.example.test/mcp', {
      method: 'POST',
      headers: { authorization: 'Bearer test-token', 'content-type': 'application/json' },
      body: '{}',
    });
    expect(m1.status).toBe(429);
    expect(m1.headers.get('retry-after')).toBe('15');
    const orglessAfterFirst = orglessCalls;
    const takesAfterFirst = mcpTakes.length;

    clock += 5_000;
    mcpIp = '198.51.100.21';
    const m2 = await mcpApp.request('https://api.example.test/mcp', {
      method: 'POST',
      headers: { authorization: 'Bearer test-token', 'content-type': 'application/json' },
      body: '{}',
    });
    expect(m2.status).toBe(429);
    expect(m2.headers.get('retry-after')).toBe('10');
    expect(mcpTakes).toHaveLength(takesAfterFirst);
    expect(orglessCalls).toBe(orglessAfterFirst);

    clock += 11_000;
    grantAllowed = true;
    const m3 = await mcpApp.request('https://api.example.test/mcp', {
      method: 'POST',
      headers: { authorization: 'Bearer test-token', 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 't', version: '1' } } }),
    });
    expect(m3.status).toBe(200);
    expect(mcpTakes.length).toBeGreaterThan(takesAfterFirst);
  });

  it('rejects saturated inFlight requests with 429 before consuming a DB mcp_grant minute slot', async () => {
    const app = new Hono();
    const takeBuckets: McpRateBucket[] = [];
    let releaseFirst!: () => void;
    let markFirstPaused!: () => void;
    const firstPaused = new Promise<void>((resolve) => {
      markFirstPaused = resolve;
    });
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let effectiveCalls = 0;
    const baseRuntime = stubRuntime([]);

    mountMcp(app, {
      config: { ...minimalConfig, MCP_GRANT_CONCURRENCY: 1 },
      runtime: {
        ...baseRuntime,
        effectiveModules: async () => {
          effectiveCalls += 1;
          if (effectiveCalls === 1) {
            markFirstPaused();
            await firstGate;
          }
          return ['core'];
        },
      } as unknown as Runtime,
      oauth: stubOauth({ callback: 0 }),
      authenticate: async () => {
        throw new Error('unused');
      },
      clientKey: () => '203.0.113.1',
      serverVersion: 'test',
      rateLimit: {
        take: async (bucket) => {
          takeBuckets.push(bucket);
          return { allowed: true, retryAfterSeconds: 0 };
        },
      },
    });

    const body = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 't', version: '1' } },
    });
    const firstPromise = app.request('https://api.example.test/mcp', {
      method: 'POST',
      headers: { authorization: 'Bearer test-token', 'content-type': 'application/json' },
      body,
    });
    await firstPaused;

    const second = await app.request('https://api.example.test/mcp', {
      method: 'POST',
      headers: { authorization: 'Bearer test-token', 'content-type': 'application/json' },
      body,
    });
    expect(second.status).toBe(429);
    expect(second.headers.get('retry-after')).toBe('1');
    expect(takeBuckets.filter((b) => b === 'mcp_grant')).toHaveLength(1);

    releaseFirst();
    expect((await firstPromise).status).toBe(200);

    const third = await app.request('https://api.example.test/mcp', {
      method: 'POST',
      headers: { authorization: 'Bearer test-token', 'content-type': 'application/json' },
      body,
    });
    expect(third.status).toBe(200);
    expect(takeBuckets.filter((b) => b === 'mcp_grant')).toHaveLength(2);
  });
});
