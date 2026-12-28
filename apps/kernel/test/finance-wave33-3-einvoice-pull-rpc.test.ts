// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Wave 33-3 oRPC handlers (Refs #13540):
// - financeEinvoicePull.preview: non-admin member uses finance.legal_entities.list,
//   cross-entity refusal, unconfigured/unavailable/ok/security-error states, viewer live-pull 403,
//   per-org rate limiting, and invalid date range refusal.
// - financeEinvoiceLifecycle.checkExport: allowed, blocked result mapping, range-based forwarding,
//   and non-lifecycle error rethrow.
import { describe, expect, it, vi } from 'vitest';
import { EInvoicePullSecurityError, type EInvoicePullTransport } from '@ludy/einvoice';
import { DomainError, type Runtime } from '@ludy/kernel-runtime';
import { createRpcHandler, type RpcChannels, type RpcContext } from '../src/rpc.ts';

const ORG_ID = '11111111-1111-4111-8111-111111111111';
const USER_ID = '22222222-2222-4222-8222-222222222222';
const ENTITY_A = '33333333-3333-4333-8333-333333333333';
const ENTITY_OTHER = '44444444-4444-4444-8444-444444444444';
const DOC_1 = '55555555-5555-4555-8555-555555555551';

const CONTEXT: RpcContext = {
  orgSlug: 'test-org',
  user: {
    userId: USER_ID,
    email: 'member@example.com',
    name: 'Test Member',
    aal: 'aal1',
    sessionId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
    mfaAt: null,
  },
};

function makeHarness(opts: {
  role?: 'owner' | 'admin' | 'member' | 'viewer';
  connections?: unknown[];
  einvoicePullCredential?: RpcChannels['einvoicePullCredential'];
  einvoicePullTransport?: RpcChannels['einvoicePullTransport'];
  lifecycleHandler?: (input: Record<string, unknown>) => Promise<unknown>;
} = {}) {
  const role = opts.role ?? 'member';
  const query = vi.fn(async (name: string, input: Record<string, unknown>) => {
    if (name === 'kernel.legal_entity.list') {
      throw new DomainError('FORBIDDEN', 403, 'kernel.legal_entity.list is ADMINS-only');
    }
    if (name === 'finance.legal_entities.list') {
      return [{ id: ENTITY_A, name: 'Cong ty A', kind: 'company', taxCode: '0101234567', isDefault: true }];
    }
    if (name === 'finance.einvoice_connection.list') {
      return opts.connections ?? [];
    }
    if (name === 'finance.einvoice_lifecycle.assert_export_allowed') {
      if (opts.lifecycleHandler) return opts.lifecycleHandler(input);
      return { checkedVoucherCount: 3 };
    }
    throw new Error(`Unexpected query: ${name}`);
  });

  const runtime = {
    installed: (mod: string) => mod === 'finance',
    forUser: vi.fn(async () => [{ orgId: ORG_ID, slug: 'test-org', name: 'Test Org', role }]),
    query,
  } as unknown as Runtime;

  const channels = (
    opts.einvoicePullCredential || opts.einvoicePullTransport
      ? {
          broker: { id: 'env' },
          einvoicePullCredential: opts.einvoicePullCredential,
          einvoicePullTransport: opts.einvoicePullTransport,
        }
      : undefined
  ) as unknown as RpcChannels | undefined;

  const handler = createRpcHandler(runtime, undefined, channels);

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

const activeViettelConn = {
  id: 'conn-1',
  connectionId: 'chan-1',
  legalEntityId: ENTITY_A,
  provider: 'viettel_sinvoice',
  sellerTaxCode: '0101234567',
  displayName: 'Viettel',
  status: 'active',
  lastTestState: 'works',
  lastTestedAt: '2026-12-20T00:00:00.000Z',
};

describe('financeEinvoicePull.preview oRPC handler (#13540)', () => {
  it('allows non-admin member via finance.legal_entities.list and returns unconfigured when resolver is wired and none connected', async () => {
    const { callRpc, query } = makeHarness({
      role: 'member',
      connections: [],
      einvoicePullCredential: async () => null,
    });
    const res = await callRpc('financeEinvoicePull/preview', {
      provider: 'viettel_sinvoice',
      direction: 'purchase',
      fromDate: '2026-12-01',
      toDate: '2026-12-31',
    });
    expect(res.status).toBe(200);
    const body = ((await res.json()) as { json: Record<string, unknown> }).json;
    expect(body.state).toBe('unconfigured');
    expect(body.readOnly).toBe(true);
    expect(body.autoWrite).toBe(false);
    expect(body.items).toEqual([]);
    expect(query).toHaveBeenCalledWith('finance.legal_entities.list', {}, expect.any(Object));
  });

  it('refuses cross-entity legalEntityId and reversed date ranges', async () => {
    const { callRpc } = makeHarness({ role: 'member', connections: [] });
    const cross = await callRpc('financeEinvoicePull/preview', {
      legalEntityId: ENTITY_OTHER,
      provider: 'viettel_sinvoice',
      direction: 'purchase',
      fromDate: '2026-12-01',
      toDate: '2026-12-31',
    });
    expect(cross.status).toBe(403);

    const reversed = await callRpc('financeEinvoicePull/preview', {
      provider: 'viettel_sinvoice',
      direction: 'purchase',
      fromDate: '2026-12-31',
      toDate: '2026-12-01',
    });
    expect(reversed.status).toBe(422);
  });

  it('returns unavailable PROVIDER_PULL_NOT_READY when credential resolver is not wired (with or without connections)', async () => {
    for (const connections of [[], [activeViettelConn]]) {
      const { callRpc } = makeHarness({ role: 'member', connections });
      const res = await callRpc('financeEinvoicePull/preview', {
        provider: 'viettel_sinvoice',
        direction: 'purchase',
        fromDate: '2026-12-01',
        toDate: '2026-12-31',
      });
      expect(res.status).toBe(200);
      const body = ((await res.json()) as { json: Record<string, unknown> }).json;
      expect(body.state).toBe('unavailable');
      expect(body.errorCode).toBe('PROVIDER_PULL_NOT_READY');
      expect(body.items).toEqual([]);
    }
  });

  it('blocks viewer from triggering live credentialed outbound pull with 403', async () => {
    const credentialFn = vi.fn(async () => JSON.stringify({ accessToken: 'test-token' }));
    const { callRpc } = makeHarness({
      role: 'viewer',
      connections: [activeViettelConn],
      einvoicePullCredential: credentialFn,
    });
    const res = await callRpc('financeEinvoicePull/preview', {
      provider: 'viettel_sinvoice',
      direction: 'purchase',
      fromDate: '2026-12-01',
      toDate: '2026-12-31',
    });
    expect(res.status).toBe(403);
    expect(credentialFn).not.toHaveBeenCalled();
  });

  it('returns read-only preview items with decimal strings, sanitizes security errors, and rate limits per org', async () => {
    let failWithSsrf = false;
    const transport: EInvoicePullTransport = async () => {
      if (failWithSsrf) {
        throw new EInvoicePullSecurityError('ssrf_blocked', 'Blocked internal IP');
      }
      return {
        status: 200,
        headers: { 'content-type': 'application/json' },
        body: new TextEncoder().encode(
          JSON.stringify({
            invoices: [
              {
                invoiceId: 'vt-1',
                supplierTaxCode: '0301234567',
                buyerTaxCode: '0101234567',
                templateCode: '1',
                invoiceSeri: 'C26TAA',
                invoiceNo: '0000012',
                issueDate: '2026-12-10',
                currency: 'VND',
                totalBeforeTax: '1000000',
                taxAmount: '100000',
                total: '1100000',
                invoiceStatus: 'Hóa đơn đã bị thay thế',
              },
            ],
            hasMore: false,
          }),
        ),
      };
    };

    const { callRpc } = makeHarness({
      role: 'member',
      connections: [activeViettelConn],
      einvoicePullCredential: async () => JSON.stringify({ accessToken: 'test-token' }),
      einvoicePullTransport: () => transport,
    });

    const okRes = await callRpc('financeEinvoicePull/preview', {
      provider: 'viettel_sinvoice',
      direction: 'purchase',
      fromDate: '2026-12-01',
      toDate: '2026-12-31',
    });
    expect(okRes.status).toBe(200);
    const okBody = ((await okRes.json()) as { json: { state: string; items: Array<{ total: string; status: string }> } }).json;
    expect(okBody.state).toBe('ok');
    expect(okBody.items[0]?.total).toBe('1100000');
    expect(okBody.items[0]?.status).toBe('replaced');

    failWithSsrf = true;
    const errRes = await callRpc('financeEinvoicePull/preview', {
      provider: 'viettel_sinvoice',
      direction: 'purchase',
      fromDate: '2026-12-01',
      toDate: '2026-12-31',
    });
    expect(errRes.status).toBe(200);
    const errBody = ((await errRes.json()) as { json: { state: string; errorCode: string } }).json;
    expect(errBody.state).toBe('error');
    expect(errBody.errorCode).toBe('ssrf_blocked');

    failWithSsrf = false;
    for (let i = 0; i < 10; i++) {
      await callRpc('financeEinvoicePull/preview', {
        provider: 'viettel_sinvoice',
        direction: 'purchase',
        fromDate: '2026-12-01',
        toDate: '2026-12-31',
      });
    }
    const limitedRes = await callRpc('financeEinvoicePull/preview', {
      provider: 'viettel_sinvoice',
      direction: 'purchase',
      fromDate: '2026-12-01',
      toDate: '2026-12-31',
    });
    const limitedBody = ((await limitedRes.json()) as { json: { state: string; errorCode: string } }).json;
    expect(limitedBody.state).toBe('error');
    expect(limitedBody.errorCode).toBe('RATE_LIMITED');
  });
});

describe('financeEinvoiceLifecycle.checkExport oRPC handler (#13540)', () => {
  it('returns allowed result when lifecycle check passes and forwards range flags', async () => {
    const { callRpc, query } = makeHarness({ role: 'member' });
    const res = await callRpc('financeEinvoiceLifecycle/checkExport', {
      legalEntityId: ENTITY_A,
      direction: 'purchase',
      from: '2026-12-01',
      to: '2026-12-31',
      useRange: true,
    });
    expect(res.status).toBe(200);
    const body = ((await res.json()) as { json: { blocked: boolean; checkedVoucherCount: number } }).json;
    expect(body.blocked).toBe(false);
    expect(body.checkedVoucherCount).toBe(3);
    expect(query).toHaveBeenCalledWith(
      'finance.einvoice_lifecycle.assert_export_allowed',
      { legalEntityId: ENTITY_A, direction: 'purchase', from: '2026-12-01', to: '2026-12-31', useRange: true },
      expect.any(Object),
    );
  });

  it('maps EINVOICE_LIFECYCLE_EXPORT_BLOCKED into structured diagnostics and rethrows other errors', async () => {
    const blockedHarness = makeHarness({
      role: 'member',
      lifecycleHandler: async () => {
        throw new DomainError('EINVOICE_LIFECYCLE_EXPORT_BLOCKED', 409, 'Blocked 1 invoice', {
          findingsCount: 1,
          blockedTotalAmount: '5500000',
          statuses: ['cancelled'],
          documentIds: [DOC_1],
          blockedItems: [
            {
              documentId: DOC_1,
              voucherNo: null,
              invoiceSeries: 'C26TAA',
              invoiceNumber: '0000042',
              lifecycleStatus: 'cancelled',
              amount: '5500000',
            },
          ],
          truncated: false,
        });
      },
    });
    const blockedRes = await blockedHarness.callRpc('financeEinvoiceLifecycle/checkExport', {
      direction: 'purchase',
      documentIds: [DOC_1],
    });
    expect(blockedRes.status).toBe(200);
    const blockedBody = ((await blockedRes.json()) as { json: Record<string, unknown> }).json;
    expect(blockedBody.blocked).toBe(true);
    expect(blockedBody.code).toBe('EINVOICE_LIFECYCLE_EXPORT_BLOCKED');
    expect(blockedBody.blockedTotalAmount).toBe('5500000');
    expect(blockedBody.blockedItems).toEqual([
      {
        documentId: DOC_1,
        voucherNo: null,
        invoiceSeries: 'C26TAA',
        invoiceNumber: '0000042',
        lifecycleStatus: 'cancelled',
        amount: '5500000',
      },
    ]);

    const truncatedHarness = makeHarness({
      role: 'member',
      lifecycleHandler: async () => {
        throw new DomainError('EINVOICE_LIFECYCLE_QUERY_TRUNCATED', 503, 'Too many rows');
      },
    });
    const truncatedRes = await truncatedHarness.callRpc('financeEinvoiceLifecycle/checkExport', {
      direction: 'purchase',
      from: '2026-01-01',
      to: '2026-12-31',
      useRange: true,
    });
    expect(truncatedRes.status).toBe(503);
  });
});
