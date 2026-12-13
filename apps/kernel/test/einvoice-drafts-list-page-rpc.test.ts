// SPDX-License-Identifier: AGPL-3.0-only
// Verifies additive einvoice.drafts.listPage oRPC endpoint and backwards-compatible einvoice.drafts.list (#8507).
import { describe, expect, it, vi } from 'vitest';
import type { Runtime } from '@ludy/kernel-runtime';
import { createRpcHandler, type RpcContext } from '../src/rpc.ts';

const ORG_ID = '11111111-1111-4111-8111-111111111111';
const USER_ID = '22222222-2222-4222-8222-222222222222';
const ENTITY_ID = '33333333-3333-4333-8333-333333333333';
const DRAFT_1 = '55555555-5555-4555-8555-555555555551';
const DRAFT_2 = '55555555-5555-4555-8555-555555555552';
const DRAFT_3 = '55555555-5555-4555-8555-555555555553';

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

function makeDraft(id: string, date: string, buyerName: string) {
  return {
    id,
    state: 'draft' as const,
    date,
    buyerName,
    buyerIdentity: null,
    total: '1100000',
    issueCount: 0,
    issuedNumber: null,
    issuedAt: null,
    eodTransmissionState: 'not_applicable' as const,
    eodTransmittedAt: null,
    errorCode: null,
    evidenceStored: false,
    updatedAt: '2026-11-22T00:00:00.000Z',
    buyerKind: 'business' as const,
    buyerHasTaxCode: true,
    seriesSymbol: '1C26TAA',
    seriesKind: 'standard_coded' as const,
    correction: null,
    correctedBy: null,
    replaced: false,
  };
}

const ALL_DRAFTS = [
  makeDraft(DRAFT_3, '2026-11-22', 'Cong ty Minh Anh'),
  makeDraft(DRAFT_2, '2026-11-22', 'Cong ty Binh Minh'),
  makeDraft(DRAFT_1, '2026-11-20', 'Cong ty An Phat'),
];

function setupHarness() {
  const query = vi.fn(async (name: string, input: Record<string, unknown>) => {
    if (name !== 'finance.einvoice_draft.list') throw new Error(`Unexpected query: ${name}`);
    const limit = typeof input.limit === 'number' ? input.limit : 200;
    const before = input.before as { invoiceDate: string; id: string } | undefined;
    const filtered = before
      ? ALL_DRAFTS.filter((d) => d.date < before.invoiceDate || (d.date === before.invoiceDate && d.id < before.id))
      : ALL_DRAFTS;
    const slice = filtered.slice(0, limit + 1);
    const truncated = slice.length > limit;
    const items = truncated ? slice.slice(0, limit) : slice;
    const last = items[items.length - 1];
    const nextCursor = truncated && last ? { invoiceDate: last.date, id: last.id } : null;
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

describe('einvoice.drafts.listPage and einvoice.drafts.list oRPC handlers (#8507)', () => {
  it('forwards paginated: true on einvoice.drafts.listPage and traverses pages without duplicates or gaps', async () => {
    const { callRpc, query } = setupHarness();

    const r1 = await callRpc('einvoice/drafts/listPage', { legalEntityId: ENTITY_ID, limit: 2 });
    expect(r1.status).toBe(200);
    const p1 = (
      (await r1.json()) as {
        json: {
          items: Array<{ id: string; date: string }>;
          truncated: boolean;
          nextCursor: { invoiceDate: string; id: string } | null;
        };
      }
    ).json;
    expect(p1.items.map((d) => d.id)).toEqual([DRAFT_3, DRAFT_2]);
    expect(p1.truncated).toBe(true);
    expect(p1.nextCursor).toEqual({ invoiceDate: '2026-11-22', id: DRAFT_2 });
    expect(query).toHaveBeenLastCalledWith(
      'finance.einvoice_draft.list',
      { legalEntityId: ENTITY_ID, limit: 2, paginated: true },
      expect.objectContaining({ orgId: ORG_ID }),
    );

    const r2 = await callRpc('einvoice/drafts/listPage', { legalEntityId: ENTITY_ID, limit: 2, before: p1.nextCursor! });
    expect(r2.status).toBe(200);
    const p2 = (
      (await r2.json()) as {
        json: {
          items: Array<{ id: string; date: string }>;
          truncated: boolean;
          nextCursor: { invoiceDate: string; id: string } | null;
        };
      }
    ).json;
    expect(p2.items.map((d) => d.id)).toEqual([DRAFT_1]);
    expect(p2.truncated).toBe(false);
    expect(p2.nextCursor).toBeNull();
    expect(query).toHaveBeenLastCalledWith(
      'finance.einvoice_draft.list',
      { legalEntityId: ENTITY_ID, limit: 2, before: { invoiceDate: '2026-11-22', id: DRAFT_2 }, paginated: true },
      expect.objectContaining({ orgId: ORG_ID }),
    );

    const combined = [...p1.items, ...p2.items].map((d) => d.id);
    expect(combined).toEqual([DRAFT_3, DRAFT_2, DRAFT_1]);
    expect(new Set(combined).size).toBe(3);
  });

  it('keeps einvoice.drafts.list backwards-compatible returning a plain array', async () => {
    const { callRpc, query } = setupHarness();

    const res = await callRpc('einvoice/drafts/list', { legalEntityId: ENTITY_ID });
    expect(res.status).toBe(200);
    const list = ((await res.json()) as { json: Array<{ id: string }> }).json;
    expect(list.map((d) => d.id)).toEqual([DRAFT_3, DRAFT_2, DRAFT_1]);
    expect(query).toHaveBeenCalledWith(
      'finance.einvoice_draft.list',
      { legalEntityId: ENTITY_ID },
      expect.objectContaining({ orgId: ORG_ID }),
    );
  });

  it('rejects out-of-range limit and malformed before cursor on einvoice.drafts.listPage', async () => {
    const { callRpc, query } = setupHarness();

    const badLimit = await callRpc('einvoice/drafts/listPage', { limit: 201 });
    expect(badLimit.status).toBe(400);

    const zeroLimit = await callRpc('einvoice/drafts/listPage', { limit: 0 });
    expect(zeroLimit.status).toBe(400);

    const badDate = await callRpc('einvoice/drafts/listPage', { before: { invoiceDate: 'not-a-date', id: DRAFT_1 } });
    expect(badDate.status).toBe(400);

    const badId = await callRpc('einvoice/drafts/listPage', { before: { invoiceDate: '2026-11-22', id: 'not-a-uuid' } });
    expect(badId.status).toBe(400);

    expect(query).not.toHaveBeenCalled();
  });
});
