// SPDX-License-Identifier: AGPL-3.0-only
// Verifies additive documents.listPage oRPC endpoint and backwards-compatible documents.list (#8504).
import { describe, expect, it, vi } from 'vitest';
import type { Runtime } from '@ludy/kernel-runtime';
import { createRpcHandler, type RpcContext } from '../src/rpc.ts';

const ORG_ID = '11111111-1111-4111-8111-111111111111';
const USER_ID = '22222222-2222-4222-8222-222222222222';
const ENTITY_ID = '33333333-3333-4333-8333-333333333333';
const PARTY_ID = '44444444-4444-4444-8444-444444444444';
const DOC_1 = '55555555-5555-4555-8555-555555555551';
const DOC_2 = '55555555-5555-4555-8555-555555555552';
const DOC_3 = '55555555-5555-4555-8555-555555555553';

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

function makeDoc(id: string, number: string, issueDate: string) {
  return {
    id,
    direction: 'purchase' as const,
    partyId: PARTY_ID,
    partyName: 'Cong ty Minh Anh',
    series: '1C26TAA',
    number,
    issueDate,
    dueDate: null,
    subtotal: '1000000',
    vatAmount: '100000',
    total: '1100000',
    journalEntryId: null,
    sourceFileId: null,
    voided: null,
    replacesDocumentId: null,
    foreign: null,
    corrects: null,
    correctedBy: [],
  };
}

const ALL_DOCS = [
  makeDoc(DOC_3, '000003', '2026-11-22'),
  makeDoc(DOC_2, '000002', '2026-11-21'),
  makeDoc(DOC_1, '000001', '2026-11-20'),
];

function setupHarness() {
  const query = vi.fn(async (name: string, input: Record<string, unknown>) => {
    if (name !== 'finance.documents.list') throw new Error(`Unexpected query: ${name}`);
    const limit = typeof input.limit === 'number' ? input.limit : 1000;
    const before = typeof input.before === 'string' ? input.before : undefined;
    let startIdx = 0;
    if (before) {
      const idx = ALL_DOCS.findIndex((d) => d.id === before);
      startIdx = idx >= 0 ? idx + 1 : ALL_DOCS.length;
    }
    const slice = ALL_DOCS.slice(startIdx, startIdx + limit + 1);
    const truncated = slice.length > limit;
    const items = truncated ? slice.slice(0, limit) : slice;
    const nextCursor = truncated ? (items[items.length - 1]?.id ?? null) : null;
    return input.paginated ? { items, truncated, nextCursor } : items;
  });

  const runtime = {
    installed: (mod: string) => mod === 'finance',
    forUser: vi.fn(async () => [{ orgId: ORG_ID, slug: 'test-org', name: 'Test Org', role: 'owner' }]),
    query,
  } as unknown as Runtime;

  const handler = createRpcHandler(runtime);

  async function callRpc(path: string, input: unknown) {
    const req = new Request(`http://localhost/api/rpc/${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ json: input }),
    });
    const matched = await handler.handle(req, { prefix: '/api/rpc', context: CONTEXT });
    if (!matched.matched) throw new Error(`RPC route not matched: ${path}`);
    return matched.response;
  }

  return { callRpc, query };
}

describe('documents.listPage and documents.list oRPC handlers (#8504)', () => {
  it('forwards paginated: true on documents.listPage and traverses pages without duplicates or gaps', async () => {
    const { callRpc, query } = setupHarness();

    const r1 = await callRpc('documents/listPage', { legalEntityId: ENTITY_ID, limit: 2 });
    expect(r1.status).toBe(200);
    const p1 = ((await r1.json()) as { json: { items: Array<{ id: string }>; truncated: boolean; nextCursor: string | null } }).json;
    expect(p1.items.map((d) => d.id)).toEqual([DOC_3, DOC_2]);
    expect(p1.truncated).toBe(true);
    expect(p1.nextCursor).toBe(DOC_2);
    expect(query).toHaveBeenLastCalledWith(
      'finance.documents.list',
      { legalEntityId: ENTITY_ID, limit: 2, paginated: true },
      expect.objectContaining({ orgId: ORG_ID }),
    );

    const r2 = await callRpc('documents/listPage', { legalEntityId: ENTITY_ID, limit: 2, before: p1.nextCursor! });
    expect(r2.status).toBe(200);
    const p2 = ((await r2.json()) as { json: { items: Array<{ id: string }>; truncated: boolean; nextCursor: string | null } }).json;
    expect(p2.items.map((d) => d.id)).toEqual([DOC_1]);
    expect(p2.truncated).toBe(false);
    expect(p2.nextCursor).toBeNull();
    expect(query).toHaveBeenLastCalledWith(
      'finance.documents.list',
      { legalEntityId: ENTITY_ID, limit: 2, before: DOC_2, paginated: true },
      expect.objectContaining({ orgId: ORG_ID }),
    );

    const combined = [...p1.items, ...p2.items].map((d) => d.id);
    expect(combined).toEqual([DOC_3, DOC_2, DOC_1]);
    expect(new Set(combined).size).toBe(3);
  });

  it('keeps documents.list backwards-compatible returning a plain array', async () => {
    const { callRpc, query } = setupHarness();

    const res = await callRpc('documents/list', { legalEntityId: ENTITY_ID });
    expect(res.status).toBe(200);
    const list = ((await res.json()) as { json: Array<{ id: string }> }).json;
    expect(list.map((d) => d.id)).toEqual([DOC_3, DOC_2, DOC_1]);
    expect(query).toHaveBeenCalledWith(
      'finance.documents.list',
      { legalEntityId: ENTITY_ID },
      expect.objectContaining({ orgId: ORG_ID }),
    );
  });

  it('rejects out-of-range limit and non-UUID before cursor on documents.listPage', async () => {
    const { callRpc, query } = setupHarness();

    const badLimit = await callRpc('documents/listPage', { limit: 1001 });
    expect(badLimit.status).toBe(400);

    const zeroLimit = await callRpc('documents/listPage', { limit: 0 });
    expect(zeroLimit.status).toBe(400);

    const badCursor = await callRpc('documents/listPage', { before: 'not-a-uuid' });
    expect(badCursor.status).toBe(400);

    expect(query).not.toHaveBeenCalled();
  });
});
