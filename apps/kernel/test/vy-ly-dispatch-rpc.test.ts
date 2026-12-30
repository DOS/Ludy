// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Wave 40-1 live oRPC routes: financeVyLy.readiness, financeVyLy.dispatch, financeVyLy.dispatchLookup (#13966).
import { describe, expect, it, vi } from 'vitest';
import {
  VY_LY_DISPATCH_COMMAND,
  VY_LY_DISPATCH_LOOKUP_QUERY,
  VY_LY_READINESS_QUERY,
} from '@ludy/kernel-contract';
import { DomainError, type Runtime } from '@ludy/kernel-runtime';
import { createRpcHandler, type RpcContext } from '../src/rpc.ts';
import type { ConversationReader } from '../src/conversations-ai.ts';

const ORG_ID = '11111111-1111-4111-8111-111111111111';
const USER_ID = '22222222-2222-4222-8222-222222222222';
const ENTITY_A = '33333333-3333-4333-8333-333333333333';
const ENTITY_OTHER = '44444444-4444-4444-8444-444444444444';
const PROPOSAL_ID = '55555555-5555-4555-8555-555555555555';

const CONTEXT: RpcContext = {
  orgSlug: 'test-org',
  user: {
    userId: USER_ID,
    email: 'owner@example.com',
    name: 'Test Owner',
    aal: 'aal1',
    sessionId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
    mfaAt: null,
  },
};

function makeHarness(opts: {
  role?: 'owner' | 'admin' | 'member' | 'viewer';
  readiness?: 'active' | 'unhired' | 'disabled';
  killSwitched?: boolean;
  denyEntity?: string;
  withAiReader?: boolean;
  dispatchStatus?: 'prepared' | 'reused' | 'empty';
} = {}) {
  const role = opts.role ?? 'owner';
  const readiness = opts.readiness ?? 'active';
  const dispatchStatus = opts.dispatchStatus ?? 'prepared';

  const query = vi.fn(async (name: string, input: Record<string, unknown>) => {
    if (name === 'kernel.org.get') {
      return { role, baseCurrency: 'VND' };
    }
    if (name === 'finance.explain.access') {
      if (opts.denyEntity && input.legalEntityId === opts.denyEntity) {
        throw new DomainError('FORBIDDEN', 403, 'Cross-entity access denied');
      }
      return { ok: true };
    }
    if (name === VY_LY_READINESS_QUERY) {
      return {
        coworkerKey: 'finance',
        readiness,
        appEnabled: readiness !== 'disabled',
        billingEntitled: readiness !== 'unhired',
        killSwitched: opts.killSwitched ?? false,
        actionHintVi: 'Trang thai Ly',
        actionHintEn: 'Ly status',
        readTools: readiness === 'active' ? ['ly_month_close', 'ly_receivables_aging'] : [],
      };
    }
    if (name === VY_LY_DISPATCH_LOOKUP_QUERY) {
      return null;
    }
    throw new Error(`Unexpected query: ${name}`);
  });

  const execute = vi.fn(async (name: string, input: Record<string, unknown>) => {
    if (name === VY_LY_DISPATCH_COMMAND) {
      return {
        kind: input.kind,
        status: dispatchStatus,
        legalEntityId: (input.legalEntityId as string | undefined) ?? ENTITY_A,
        idempotencyKey: input.idempotencyKey,
        packKey: input.kind === 'month_end_close_pack' ? 'pack-1' : null,
        currency: 'VND',
        itemCount: dispatchStatus === 'empty' ? 0 : 1,
        totalAmount: dispatchStatus === 'empty' ? '0' : '1500000',
        createdProposalIds: dispatchStatus === 'prepared' ? [PROPOSAL_ID] : [],
        reusedProposalIds: dispatchStatus === 'reused' ? [PROPOSAL_ID] : [],
        skippedCount: 0,
        failedCount: 0,
        postedEntriesCreated: 0,
        outboundSendsCreated: 0,
        bankTransfersCreated: 0,
        requiresHumanApproval: true,
        tainted: Boolean(input.taintedAiInput),
      };
    }
    throw new Error(`Unexpected command: ${name}`);
  });

  const runtime = {
    installed: (mod: string) => mod === 'finance',
    forUser: vi.fn(async () => [{ orgId: ORG_ID, slug: 'test-org', name: 'Test Org', role }]),
    query,
    execute,
  } as unknown as Runtime;

  const orchestrateVyLyDispatch = vi.fn(async () => ({
    status: 'prepared' as const,
    dispatched: true as const,
    ai: 'used' as const,
    killSwitched: false,
    rationale: 'Planned by AI for review only.',
    tainted: true,
    readResults: [],
    result: {
      kind: 'month_end_close_pack' as const,
      status: 'prepared' as const,
      legalEntityId: ENTITY_A,
      idempotencyKey: 'rpc-ai-key-01',
      packKey: 'pack-1',
      currency: 'VND',
      itemCount: 1,
      totalAmount: '1500000',
      createdProposalIds: [PROPOSAL_ID],
      reusedProposalIds: [],
      skippedCount: 0,
      failedCount: 0,
      postedEntriesCreated: 0 as const,
      outboundSendsCreated: 0 as const,
      bankTransfersCreated: 0 as const,
      requiresHumanApproval: true as const,
      tainted: true,
    },
  }));

  const reader = opts.withAiReader
    ? ({
        intents: vi.fn(),
        rank: vi.fn(),
        rankCompanies: vi.fn(),
        orchestrateVyLyDispatch,
      } as unknown as ConversationReader)
    : undefined;

  const handler = createRpcHandler(
    runtime,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    opts.withAiReader ? () => ({ reserve: async () => ({}), record: async () => {} } as never) : undefined,
    Boolean(opts.withAiReader),
    reader,
  );

  async function callRpc(path: string, input: unknown) {
    const req = new Request(`http://localhost/api/rpc/${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ json: input }),
    });
    const matched = await handler.handle(req, { prefix: '/api/rpc', context: CONTEXT });
    if (!matched.matched) throw new Error(`RPC route not matched: ${path}`);
    return { status: matched.response.status, body: (await matched.response.json()) as { json?: unknown } };
  }

  return { callRpc, query, execute, orchestrateVyLyDispatch };
}

describe('financeVyLy oRPC routes (#13966)', () => {
  it('exposes readiness and dispatchLookup with per-user rate limiting', async () => {
    const h = makeHarness({ readiness: 'active' });
    const r = await h.callRpc('financeVyLy/readiness', {});
    expect(r.status).toBe(200);
    expect(r.body.json).toMatchObject({ coworkerKey: 'finance', readiness: 'active' });

    const l = await h.callRpc('financeVyLy/dispatchLookup', {
      idempotencyKey: 'rpc-lookup-key-01',
    });
    expect(l.status).toBe(200);
    expect(l.body.json).toBeNull();

    // Exhaust 30/min readiness bucket -> 429 RATE_LIMITED.
    let lastStatus = 200;
    for (let i = 0; i < 31; i++) {
      const next = await h.callRpc('financeVyLy/readiness', {});
      lastStatus = next.status;
    }
    expect(lastStatus).toBe(429);
  });

  it('rejects viewer before AI planning and prevents member from calling AI planner', async () => {
    const viewer = makeHarness({ role: 'viewer', withAiReader: true });
    const vr = await viewer.callRpc('financeVyLy/dispatch', {
      taskText: 'Chot so thang 2026-10',
      idempotencyKey: 'rpc-viewer-key-01',
    });
    expect(vr.status).toBe(403);
    expect(viewer.orchestrateVyLyDispatch).not.toHaveBeenCalled();
    expect(viewer.execute).not.toHaveBeenCalled();

    const member = makeHarness({ role: 'member', withAiReader: true });
    const mr = await member.callRpc('financeVyLy/dispatch', {
      taskText: 'Chot so thang 2026-10',
      idempotencyKey: 'rpc-member-key-01',
    });
    expect(mr.status).toBe(200);
    expect(member.orchestrateVyLyDispatch).not.toHaveBeenCalled();
    expect(mr.body.json).toMatchObject({
      status: 'prepared',
      ai: 'off',
      result: {
        kind: 'month_end_close_pack',
        postedEntriesCreated: 0,
        outboundSendsCreated: 0,
        bankTransfersCreated: 0,
        requiresHumanApproval: true,
      },
    });
  });

  it('checks entity access (including explicitRequest.legalEntityId) before AI planner and blocks cross-entity requests', async () => {
    const h = makeHarness({ role: 'owner', withAiReader: true, denyEntity: ENTITY_OTHER });
    const res = await h.callRpc('financeVyLy/dispatch', {
      taskText: 'Chot so thang 2026-10',
      legalEntityId: ENTITY_OTHER,
      idempotencyKey: 'rpc-cross-ent-01',
    });
    expect(res.status).toBe(403);
    expect(h.orchestrateVyLyDispatch).not.toHaveBeenCalled();
    expect(h.execute).not.toHaveBeenCalled();

    const innerOnly = await h.callRpc('financeVyLy/dispatch', {
      taskText: '',
      idempotencyKey: 'rpc-cross-ent-02',
      explicitRequest: {
        kind: 'month_end_close_pack',
        month: '2026-10',
        legalEntityId: ENTITY_OTHER,
        idempotencyKey: 'rpc-cross-ent-02',
      },
    });
    expect(innerOnly.status).toBe(403);
    expect(h.execute).not.toHaveBeenCalled();
  });

  it('does not charge org-wide dispatch budget on unauthorized viewer calls', async () => {
    const h = makeHarness({ role: 'viewer', withAiReader: true });
    for (let i = 0; i < 8; i++) {
      const vr = await h.callRpc('financeVyLy/dispatch', {
        taskText: 'Chot so thang 2026-10',
        idempotencyKey: `rpc-viewer-spam-0${i}`,
      });
      expect(vr.status).toBe(403);
    }
    expect(h.orchestrateVyLyDispatch).not.toHaveBeenCalled();
  });

  it('rejects mismatched explicitRequest idempotencyKey or legalEntityId at contract layer', async () => {
    const h = makeHarness({ role: 'owner' });
    const badKey = await h.callRpc('financeVyLy/dispatch', {
      taskText: '',
      idempotencyKey: 'rpc-outer-key-01',
      explicitRequest: {
        kind: 'month_end_close_pack',
        month: '2026-10',
        idempotencyKey: 'rpc-inner-key-99',
      },
    });
    expect(badKey.status).toBe(400);

    const badEntity = await h.callRpc('financeVyLy/dispatch', {
      taskText: '',
      idempotencyKey: 'rpc-outer-key-02',
      legalEntityId: ENTITY_A,
      explicitRequest: {
        kind: 'month_end_close_pack',
        month: '2026-10',
        legalEntityId: ENTITY_OTHER,
        idempotencyKey: 'rpc-outer-key-02',
      },
    });
    expect(badEntity.status).toBe(400);
  });

  it('runs AI planner for owner on natural-language task and deterministic fallback when AI is off', async () => {
    const aiOn = makeHarness({ role: 'owner', withAiReader: true });
    const rOn = await aiOn.callRpc('financeVyLy/dispatch', {
      taskText: 'Chot so thang 2026-10',
      idempotencyKey: 'rpc-ai-key-01',
    });
    expect(rOn.status).toBe(200);
    expect(aiOn.orchestrateVyLyDispatch).toHaveBeenCalledTimes(1);
    expect(rOn.body.json).toMatchObject({
      status: 'prepared',
      ai: 'used',
      tainted: true,
      result: { postedEntriesCreated: 0, outboundSendsCreated: 0, bankTransfersCreated: 0 },
    });

    const aiOff = makeHarness({ role: 'owner', withAiReader: false });
    const rOff = await aiOff.callRpc('financeVyLy/dispatch', {
      taskText: 'Nhac thu no qua han',
      idempotencyKey: 'rpc-off-key-01',
    });
    expect(rOff.status).toBe(200);
    expect(rOff.body.json).toMatchObject({
      status: 'prepared',
      ai: 'off',
      result: { kind: 'ar_reminder_drafts', postedEntriesCreated: 0, outboundSendsCreated: 0 },
    });
  });

  it('rate-limits dispatch requests per org/user', async () => {
    const h = makeHarness({ role: 'owner' });
    let lastStatus = 200;
    for (let i = 0; i < 7; i++) {
      const r = await h.callRpc('financeVyLy/dispatch', {
        taskText: 'Chot so thang 2026-10',
        idempotencyKey: `rpc-rate-key-0${i}`,
      });
      lastStatus = r.status;
    }
    expect(lastStatus).toBe(429);
  });

  it('returns actionable unhired state without executing dispatch or calling AI when Ly is not hired', async () => {
    const h = makeHarness({ role: 'owner', readiness: 'unhired', withAiReader: false });
    const r = await h.callRpc('financeVyLy/dispatch', {
      taskText: 'Chot so thang 2026-10',
      idempotencyKey: 'rpc-unhired-01',
    });
    expect(r.status).toBe(200);
    expect(r.body.json).toMatchObject({ status: 'unhired', dispatched: false, ai: 'off' });
    expect(h.execute).not.toHaveBeenCalled();
  });

  it('maps MODULE_OFF to disabled on both readiness and dispatch', async () => {
    const moduleOffRuntime = {
      installed: (mod: string) => mod === 'finance',
      forUser: vi.fn(async () => [{ orgId: ORG_ID, slug: 'test-org', name: 'Test Org', role: 'owner' }]),
      query: vi.fn(async (name: string) => {
        if (name === 'kernel.org.get') return { role: 'owner', baseCurrency: 'VND' };
        if (name === VY_LY_READINESS_QUERY || name === 'finance.explain.access') {
          throw new DomainError('MODULE_OFF', 403, 'Accounting app disabled');
        }
        throw new Error(`Unexpected query: ${name}`);
      }),
      execute: vi.fn(),
    } as unknown as Runtime;
    const offHandler = createRpcHandler(moduleOffRuntime);
    const call = async (path: string, input: unknown) => {
      const req = new Request(`http://localhost/api/rpc/${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ json: input }),
      });
      const matched = await offHandler.handle(req, { prefix: '/api/rpc', context: CONTEXT });
      if (!matched.matched) throw new Error(`RPC route not matched: ${path}`);
      return { status: matched.response.status, body: (await matched.response.json()) as { json?: unknown } };
    };

    const r = await call('financeVyLy/readiness', {});
    expect(r.status).toBe(200);
    expect(r.body.json).toMatchObject({ coworkerKey: 'finance', readiness: 'disabled', appEnabled: false });

    const d = await call('financeVyLy/dispatch', {
      taskText: 'Chot so thang 2026-10',
      idempotencyKey: 'rpc-module-off-01',
    });
    expect(d.status).toBe(200);
    expect(d.body.json).toMatchObject({ status: 'disabled', dispatched: false, ai: 'off' });
  });
});
