// SPDX-License-Identifier: AGPL-3.0-only
// Tests for the offline sandbox comment RPC endpoint (#2331 item 3): gated on channels.sandbox and per-org rate-limit
// stamp pruning.
import { describe, expect, it } from 'vitest';
import { createRpcHandler, takeSandboxStamp, type RpcContext } from '../src/rpc.ts';
import type { CredentialBroker, Runtime } from '@ludy/kernel-runtime';

const ORG_A = '11111111-1111-4111-8111-111111111111';
const ORG_B = '22222222-2222-4222-8222-222222222222';
const CONN_A = '33333333-3333-4333-8333-333333333333';

const stubRuntime = () => {
  const executed: Array<{ command: string; orgId: string }> = [];
  const enqueued: string[] = [];
  const runtime = {
    installed: () => true,
    execute: async (command: string, _input: unknown, opts: { orgId: string }) => {
      executed.push({ command, orgId: opts.orgId });
      return { accountId: 'sbx-acc', events: [] };
    },
    orgless: async (fn: (db: unknown) => Promise<unknown>) => {
      enqueued.push('called');
      const fakeDb = {
        getExecutor: () => ({
          transformQuery: (node: unknown) => node,
          compileQuery: () => ({ query: {}, sql: '', parameters: [] }),
          executeQuery: async () => ({ rows: [{ conversation_inbound_enqueue: '1' }] }),
        }),
      };
      return fn(fakeDb);
    },
  } as unknown as Runtime;
  return { runtime, executed, enqueued };
};

const stubBroker = {
  id: 'test',
  seal: () => {
    throw new Error('unused');
  },
  open: () => {
    throw new Error('unused');
  },
} as unknown as CredentialBroker;

const rpcContext = (orgId: string): RpcContext => ({
  user: {
    userId: '44444444-4444-4444-8444-444444444444',
    email: 'owner@example.com',
    name: null,
    aal: 'aal1',
    sessionId: '',
    mfaAt: null,
    extension: {
      orgId,
      userId: '44444444-4444-4444-8444-444444444444',
      tokenId: '55555555-5555-4555-8555-555555555555',
      scopes: [],
      expiresAt: '2099-01-01T00:00:00.000Z',
    },
  },
  orgSlug: null,
});

const sandboxRequest = () =>
  new Request('http://localhost/api/rpc/conversations/sandboxComment', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ json: { connectionId: CONN_A, postId: 'post-1', text: 'Xin chao' } }),
  });

describe('sandboxComment gate and per-org stamp pruning (#2331 item 3)', () => {
  it('refuses sandboxComment with 404 when channels.sandbox is disabled', async () => {
    const { runtime, executed, enqueued } = stubRuntime();
    const handler = createRpcHandler(runtime, undefined, { broker: stubBroker, sandbox: false });
    const res = await handler.handle(sandboxRequest(), { prefix: '/api/rpc', context: rpcContext(ORG_A) });
    expect(res.matched).toBe(true);
    expect(res.response?.status).toBe(404);
    expect(await res.response?.json()).toMatchObject({ json: { code: 'CHANNEL_PROVIDER_DISABLED' } });
    expect(executed).toHaveLength(0);
    expect(enqueued).toHaveLength(0);
  });

  it('allows sandboxComment when channels.sandbox is true and enforces 30/min per org', async () => {
    let now = 1_000_000;
    const { runtime, executed } = stubRuntime();
    const handler = createRpcHandler(runtime, undefined, { broker: stubBroker, sandbox: true, connectClock: () => now });
    for (let i = 0; i < 30; i++) {
      const res = await handler.handle(sandboxRequest(), { prefix: '/api/rpc', context: rpcContext(ORG_A) });
      expect(res.response?.status).toBe(200);
    }
    expect(executed).toHaveLength(30);
    const over = await handler.handle(sandboxRequest(), { prefix: '/api/rpc', context: rpcContext(ORG_A) });
    expect(over.response?.status).toBe(429);
    // Other org is unaffected.
    const orgB = await handler.handle(sandboxRequest(), { prefix: '/api/rpc', context: rpcContext(ORG_B) });
    expect(orgB.response?.status).toBe(200);
    // After 60 seconds, ORG_A is allowed again.
    now += 60_000;
    const afterWindow = await handler.handle(sandboxRequest(), { prefix: '/api/rpc', context: rpcContext(ORG_A) });
    expect(afterWindow.response?.status).toBe(200);
  });

  it('prunes expired org buckets from sandboxStamps so inactive orgs do not leak memory', () => {
    const stamps = new Map<string, number[]>();
    expect(takeSandboxStamp(stamps, ORG_A, 1_000, 2)).toBe(true);
    expect(takeSandboxStamp(stamps, ORG_B, 2_000, 2)).toBe(true);
    expect(stamps.size).toBe(2);
    // Max org cap reached while both are active.
    expect(takeSandboxStamp(stamps, 'org-c', 3_000, 2)).toBe(false);
    // Once ORG_A and ORG_B expire (>60s), they are pruned on the next call.
    expect(takeSandboxStamp(stamps, 'org-c', 62_001, 2)).toBe(true);
    expect([...stamps.keys()]).toEqual(['org-c']);
    // After org-c expires, a new call prunes org-c too.
    expect(takeSandboxStamp(stamps, ORG_A, 122_002, 2)).toBe(true);
    expect([...stamps.keys()]).toEqual([ORG_A]);
  });
});
