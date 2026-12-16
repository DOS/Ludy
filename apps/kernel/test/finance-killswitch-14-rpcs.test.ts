// SPDX-License-Identifier: AGPL-3.0-only
// Verifies that engaging the finance AI kill-switch (`finance.ly_ops.kill_switch.check` -> `{ stopped: true }`)
// prevents LLM calls and returns deterministic AI-off fallbacks across all 14 remaining interactive Accounting AI
// RPC handlers in apps/kernel/src/rpc.ts (#8442).
import { describe, expect, it, vi } from 'vitest';
import type { Runtime } from '@ludy/kernel-runtime';
import type { ConversationReader } from '../src/conversations-ai.ts';
import { createRpcHandler, type RpcChannels, type RpcContext } from '../src/rpc.ts';

const ORG_ID = '11111111-1111-4111-8111-111111111111';
const USER_ID = '22222222-2222-4222-8222-222222222222';
const ENTITY_ID = '33333333-3333-4333-8333-333333333333';
const PARTY_ID = '44444444-4444-4444-8444-444444444444';
const DOC_ID = '55555555-5555-4555-8555-555555555555';
const ITEM_ID = '66666666-6666-4666-8666-666666666666';
const WH_FROM_ID = '77777777-7777-4777-8777-777777777777';
const WH_TO_ID = '88888888-8888-4888-8888-888888888888';
const CONN_ID = '99999999-9999-4999-8999-999999999999';
const FILE_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const LINE_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const LOT_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const ENTRY_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';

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

function makeSpyReader() {
  const reader = {
    openingInvoiceDraft: vi.fn(async () => ({
      aiStatus: 'ok' as const,
      candidates: [{ invoiceNumber: 'HD001', invoiceDate: '2026-09-15', amount: '1000000' }],
    })),
    askBooksPick: vi.fn(async () => ({
      kind: 'choice' as const,
      entry: 'cash_balance' as const,
      period: 'this_month' as const,
      lead: 'Tien mat thang nay',
    })),
    advanceSettleProposal: vi.fn(async () => ({
      aiStatus: 'ok' as const,
      selectedIds: [DOC_ID],
      note: 'De xuat thanh toan tam ung',
    })),
    reminderWords: vi.fn(async () => ({
      kind: 'words' as const,
      words: { lead: 'Kinh chao quy khach', closing: 'Tran trong cam on' },
    })),
    einvoiceReasonSuggestion: vi.fn(async () => ({
      kind: 'choice' as const,
      index: 0,
      why: 'Sai thong tin ten hang hoa',
    })),
    einvoiceDraft: vi.fn(async () => ({
      kind: 'draft' as const,
      buyerIndex: null,
      lines: [{ description: 'Dich vu tu van', unit: 'goi', quantity: '1', unitPrice: '500000', vatRate: '10%' }],
    })),
    marketplaceStockAnomaly: vi.fn(async () => ({
      kind: 'note' as const,
      text: 'Co san pham bi chan dong bo ton kho.',
    })),
    marketplaceColumns: vi.fn(async () => ({
      kind: 'proposal' as const,
      assignments: [{ column: 0, field: 'orderNo' as const }],
    })),
    stockMatch: vi.fn(async () => [{ itemIndex: 0, reason: 'Trung ten san pham' }]),
    stockTransferSuggest: vi.fn(async () => ({
      kind: 'note' as const,
      text: 'Nen dieu chuyen hang tu kho chinh sang kho phu.',
    })),
    stockExpiryAlert: vi.fn(async () => ({
      kind: 'note' as const,
      text: 'Co lo hang sap het han trong thang nay.',
    })),
    reorderText: vi.fn(async () => ({
      kind: 'text' as const,
      text: 'Kinh gui nha cung cap, chung toi can dat them hang.',
    })),
    bankLineAccount: vi.fn(async () => ({
      kind: 'pick' as const,
      code: '6422',
    })),
  };
  return reader;
}

function makeFixtureQueries(killSwitchStopped: () => boolean) {
  const seenQueries: string[] = [];

  const query = vi.fn(async (name: string): Promise<unknown> => {
    seenQueries.push(name);
    switch (name) {
      case 'finance.ly_ops.kill_switch.check':
        return { stopped: killSwitchStopped() };
      case 'finance.opening_invoice.draft_source':
        return {
          legalEntityId: ENTITY_ID,
          entryId: ENTRY_ID,
          lineNo: 1,
          partyId: PARTY_ID,
          partyName: 'Cong ty ABC',
          accountCode: '131',
          openingDate: '2026-01-01',
          lineAmount: '1000000',
        };
      case 'finance.advance.settle_candidates':
        return {
          asOf: '2026-10-15',
          legalEntityId: ENTITY_ID,
          partyId: PARTY_ID,
          partyName: 'Nguyen Van A',
          openBalance: '1000000',
          oldestDate: '2026-10-01', isOverdue: false,
          candidates: [
            {
              documentId: DOC_ID,
              invoiceSeries: '1C26TAA',
              invoiceNumber: '0000001',
              invoiceDate: '2026-10-10',
              supplierPartyId: PARTY_ID,
              supplierName: 'Nha cung cap X',
              total: '1000000',
              matchReason: 'named_party',
              summary: 'Chi phi van phong',
            },
          ],
          truncated: false,
        };
      case 'finance.payment_reminder.draft':
        return {
          partyId: PARTY_ID,
          noticeLevel: 1,
          level: 1,
          stage: 'overdue',
          lang: 'vi',
          org: 'Cong ty Test',
        };
      case 'finance.einvoice.reason_source':
        return {
          codes: [{ code: '01', label: 'Dieu chinh ten hang hoa' }],
          buyerKind: 'business',
          originalDate: '2026-10-01',
          lines: [{ description: 'Dich vu tu van', unit: 'goi', quantity: '1', vatRate: '10%' }],
        };
      case 'finance.einvoice_draft.suggest_source':
        return {
          parties: [],
          orgRates: [{ vatRate: '10%', n: 3 }],
          formBuyerRates: null,
          invoice: null,
        };
      case 'finance.marketplace_connection.list':
        return [{ id: CONN_ID, provider: 'marketplace_shopee' }];
      case 'finance.marketplace_stock.preview':
        return {
          connectionId: CONN_ID,
          platform: 'shopee',
          stockWritebackEnabled: true,
          providerEnabled: true,
          totalItems: 1,
          blockedCount: 1,
          zeroOutWarningCount: 0,
          items: [
            {
              itemCode: 'SKU-01',
              itemName: 'Ca phe rang xay',
              sellerSku: 'SP-01',
              onHand: '5',
              safetyBuffer: '2',
              pushableQuantity: '3',
              blockers: ['unmapped_variant'],
              warnings: [],
            },
          ],
        };
      case 'finance.marketplace_stock.push_list':
        return [];
      case 'finance.marketplace.columns':
        return {
          state: 'done',
          failure: null,
          refusal: null,
          mapping: null,
          requestedAt: '2026-10-15T00:00:00Z',
          finishedAt: '2026-10-15T00:01:00Z',
          sheet: {
            headerRow: 0,
            columns: [
              { index: 0, header: 'Order ID', samples: ['999999'], buyer: false },
              { index: 1, header: 'SKU', samples: ['aaa-99'], buyer: false },
              { index: 2, header: 'Quantity', samples: ['9'], buyer: false },
            ],
          },
          preview: null,
        };
      case 'finance.marketplace.suggest_source':
        return {
          lines: [{ lineId: LINE_ID, text: 'Ca phe rang xay 500g' }],
          items: [{ id: ITEM_ID, code: 'CF-500', name: 'Ca phe rang xay', unit: 'goi' }],
        };
      case 'finance.stock.suggest_source':
        return {
          lines: [{ documentId: DOC_ID, lineNo: 1, description: 'Ca phe rang xay 500g', unit: 'goi' }],
          items: [{ id: ITEM_ID, code: 'CF-500', name: 'Ca phe rang xay', unit: 'goi' }],
        };
      case 'finance.stock_transfer.suggest_source':
        return {
          legalEntityId: ENTITY_ID,
          activeWarehouseCount: 2,
          suggestions: [
            {
              itemId: ITEM_ID,
              itemCode: 'CF-500',
              itemName: 'Ca phe rang xay',
              unit: 'goi',
              fromWarehouseId: WH_FROM_ID,
              fromWarehouseCode: 'KHO-1',
              fromWarehouseName: 'Kho chinh',
              fromOnHand: '20',
              toWarehouseId: WH_TO_ID,
              toWarehouseCode: 'KHO-2',
              toWarehouseName: 'Kho phu',
              toOnHand: '1',
              suggestedQuantity: '5',
            },
          ],
        };
      case 'finance.stock_lot.expiring':
        return {
          legalEntityId: ENTITY_ID,
          asOfDate: '2026-10-15',
          warnDays: 30,
          expiredCount: 0,
          expiringCount: 1,
          lots: [
            {
              lotId: LOT_ID,
              legalEntityId: ENTITY_ID,
              itemId: ITEM_ID,
              itemCode: 'CF-500',
              itemName: 'Ca phe rang xay',
              unit: 'goi',
              lotCode: 'LOT-01',
              expiryDate: '2026-10-25',
              daysLeft: 10,
              status: 'expiring',
              onHand: '5',
            },
          ],
        };
      case 'finance.stock.reorder_source':
        return {
          orgName: 'Cong ty Test',
          supplier: { partyId: PARTY_ID, name: 'Nha cung cap X', email: null },
          items: [{ name: 'Ca phe rang xay', quantity: '10', unit: 'goi' }],
          template: 'Dat hang: Ca phe rang xay x 10 goi',
        };
      case 'finance.bank.account_suggestion':
        return {
          eligible: true,
          direction: 'out',
          description: 'Phi dich vu ngan hang thang 10',
          learned: null,
          keyword: null,
          options: [{ code: '6422', name: 'Chi phi quan ly doanh nghiep' }],
        };
      case 'finance.statements.period':
        return {
          period: { period: '2026-10', from: '2026-10-01', to: '2026-10-31' },
          b01: { lines: [{ code: '110', amount: '5000000' }] },
          b02: { lines: [] },
        };
      case 'finance.legal_entities.list':
        return [{ id: ENTITY_ID, isDefault: true, kind: 'enterprise' }];
      case 'kernel.tax_profile.get':
        return { fiscalYearEndMonth: 12 };
      default:
        throw new Error(`Unexpected runtime.query in test: ${name}`);
    }
  });

  return { query, seenQueries };
}

function setupHarness(initialStopped: boolean) {
  const stopped = initialStopped;
  const spyReader = makeSpyReader();
  const { query, seenQueries } = makeFixtureQueries(() => stopped);

  const runtime = {
    installed: (mod: string) => mod === 'finance',
    forUser: vi.fn(async () => [{ orgId: ORG_ID, slug: 'test-org', name: 'Test Org', role: 'owner' }]),
    query,
  } as unknown as Runtime;

  const channels = {
    marketplaceStockWritebackProviders: ['shopee'],
  } as unknown as RpcChannels;

  const handler = createRpcHandler(
    runtime,
    undefined,
    channels,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    true,
    spyReader as unknown as ConversationReader,
  );

  async function callRpc<T>(path: string, input: unknown): Promise<T> {
    const req = new Request(`http://localhost/api/rpc/${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ json: input }),
    });
    const matched = await handler.handle(req, { prefix: '/api/rpc', context: CONTEXT });
    expect(matched.matched).toBe(true);
    expect(matched.response?.status).toBe(200);
    const body = (await matched.response?.json()) as { json: T };
    return body.json;
  }

  return {
    callRpc,
    spyReader,
    seenQueries,
    totalLlmCalls: () =>
      Object.values(spyReader).reduce((sum, fn) => sum + fn.mock.calls.length, 0),
  };
}

describe('finance AI kill-switch across remaining 14 interactive Accounting AI RPCs (#8442)', () => {
  it('stops all 14 RPC handlers from calling any LLM and returns deterministic off-mode responses when kill-switch is engaged', async () => {
    const h = setupHarness(true);

    const cases: Array<{
      name: string;
      path: string;
      input: unknown;
      assertOff: (result: Record<string, unknown>) => void;
    }> = [
      {
        name: '1. openingInvoice.draftFromStatement',
        path: 'openingInvoice/draftFromStatement',
        input: { partyId: PARTY_ID, accountCode: '131', statementText: 'HD001 1,000,000' },
        assertOff: (res) => {
          expect(res.aiStatus).toBe('off');
          expect(res.draftRows).toEqual([]);
          expect(res.warnings).toEqual([{ code: 'ai_off' }]);
          expect(res.proposedTotal).toBe('0');
          expect(res.note).toBeNull();
          expect(res.asOf).toBe('2026-10-15');
          expect(res.legalEntityId).toBe(ENTITY_ID);
          expect(res.partyId).toBe(PARTY_ID);
          expect(res.partyName).toBe('Nguyen Van A');
          expect(res.openBalance).toBe('1000000');
          expect(res.oldestDate).toBe('2026-10-01');
          expect(res.isOverdue).toBe(false);
          expect(res.truncated).toBe(false);

        },
      },
      {
        name: '2. financeAskBooks.ask',
        path: 'financeAskBooks/ask',
        input: { question: 'Tien mat thang nay bao nhieu?', lang: 'vi' },
        assertOff: (res) => {
          expect(res).toEqual({ ai: 'off', state: 'none', lead: null, card: null, pick: null });
        },
      },
      {
        name: '3. financeStaffAdvances.proposeSettle',
        path: 'financeStaffAdvances/proposeSettle',
        input: { partyId: PARTY_ID, language: 'vi' },
        assertOff: (res) => {
          expect(res.aiStatus).toBe('off');
          expect(res.selectedIds).toEqual([]);
          expect(res.warnings).toEqual([{ code: 'ai_off' }]);
          expect(res.proposedTotal).toBe('0');
          expect(res.note).toBeNull();
          expect(res.asOf).toBe('2026-10-15');
          expect(res.legalEntityId).toBe(ENTITY_ID);
          expect(res.partyId).toBe(PARTY_ID);
          expect(res.partyName).toBe('Nguyen Van A');
          expect(res.openBalance).toBe('1000000');
          expect(res.oldestDate).toBe('2026-10-01');
          expect(res.isOverdue).toBe(false);
          expect(res.truncated).toBe(false);

        },
      },
      {
        name: '4. paymentReminders.wording',
        path: 'paymentReminders/wording',
        input: { partyId: PARTY_ID },
        assertOff: (res) => {
          expect(res).toEqual({ ai: 'off', words: null });
        },
      },
      {
        name: '5. einvoice.drafts.suggestReason',
        path: 'einvoice/drafts/suggestReason',
        input: { originalDraftId: DOC_ID, kind: 'adjustment', note: 'Sai ten hang hoa' },
        assertOff: (res) => {
          expect(res).toEqual({ ai: 'off', code: null, label: null, why: null });
        },
      },
      {
        name: '6. einvoice.drafts.suggest',
        path: 'einvoice/drafts/suggest',
        input: { text: '1 goi dich vu tu van 500000 VAT 10%', date: '2026-10-15' },
        assertOff: (res) => {
          expect(res).toEqual({ ai: 'off', lines: [], buyer: null });
        },
      },
      {
        name: '7. marketplace.stockWriteback.anomalyBrief',
        path: 'marketplace/stockWriteback/anomalyBrief',
        input: { connectionId: CONN_ID, lang: 'vi' },
        assertOff: (res) => {
          expect(res.ai).toBe('off');
          expect(typeof res.summary).toBe('string');
          expect((res.summary as string).length).toBeGreaterThan(0);
        },
      },
      {
        name: '8. marketplace.columnsProposal',
        path: 'marketplace/columnsProposal',
        input: { fileId: FILE_ID, lang: 'vi' },
        assertOff: (res) => {
          expect(res).toEqual({ ai: 'off', assignments: [] });
        },
      },
      {
        name: '9. marketplace.suggest',
        path: 'marketplace/suggest',
        input: { legalEntityId: ENTITY_ID, lineIds: [LINE_ID], lang: 'vi' },
        assertOff: (res) => {
          expect(res).toEqual({ ai: 'off', suggestions: [] });
        },
      },
      {
        name: '10. stock.suggest',
        path: 'stock/suggest',
        input: { legalEntityId: ENTITY_ID, lines: [{ documentId: DOC_ID, lineNo: 1 }], lang: 'vi' },
        assertOff: (res) => {
          expect(res).toEqual({ ai: 'off', suggestions: [] });
        },
      },
      {
        name: '11. stock.transfers.suggest',
        path: 'stock/transfers/suggest',
        input: { legalEntityId: ENTITY_ID, lang: 'vi' },
        assertOff: (res) => {
          expect(res.ai).toBe('off');
          expect(typeof res.explanation).toBe('string');
          expect((res.explanation as string).length).toBeGreaterThan(0);
        },
      },
      {
        name: '12. stock.lots.expiryAlert',
        path: 'stock/lots/expiryAlert',
        input: { legalEntityId: ENTITY_ID, lang: 'vi' },
        assertOff: (res) => {
          expect(res.ai).toBe('off');
          expect(typeof res.summary).toBe('string');
          expect((res.summary as string).length).toBeGreaterThan(0);
        },
      },
      {
        name: '13. stock.reorderDraft',
        path: 'stock/reorderDraft',
        input: { legalEntityId: ENTITY_ID, items: [{ itemId: ITEM_ID, quantity: '10' }], lang: 'vi' },
        assertOff: (res) => {
          expect(res.ai).toBe('off');
          expect(res.text).toBe('Dat hang: Ca phe rang xay x 10 goi');
        },
      },
      {
        name: '14. bank.accountSuggest',
        path: 'bank/accountSuggest',
        input: { bankLineId: LINE_ID },
        assertOff: (res) => {
          expect(res).toEqual({ ai: 'off', suggestion: null });
        },
      },
    ];

    for (const tc of cases) {
      const beforeChecks = h.seenQueries.filter((q) => q === 'finance.ly_ops.kill_switch.check').length;
      const result = await h.callRpc<Record<string, unknown>>(tc.path, tc.input);
      const afterChecks = h.seenQueries.filter((q) => q === 'finance.ly_ops.kill_switch.check').length;
      expect(afterChecks, `${tc.name} must query finance.ly_ops.kill_switch.check`).toBe(beforeChecks + 1);
      tc.assertOff(result);
    }

    expect(h.totalLlmCalls()).toBe(0);
  });

  it('allows LLM invocation when kill-switch is disengaged', async () => {
    const h = setupHarness(false);

    const einvoiceRes = await h.callRpc<{ ai: string }>('einvoice/drafts/suggest', {
      text: '1 goi dich vu tu van 500000 VAT 10%',
      date: '2026-10-15',
    });
    expect(einvoiceRes.ai).toBe('used');
    expect(h.spyReader.einvoiceDraft).toHaveBeenCalledTimes(1);

    const reasonRes = await h.callRpc<{ ai: string; code: string | null }>('einvoice/drafts/suggestReason', {
      originalDraftId: DOC_ID,
      kind: 'adjustment',
      note: 'Sai ten hang hoa',
    });
    expect(reasonRes.ai).toBe('used');
    expect(reasonRes.code).toBe('01');
    expect(h.spyReader.einvoiceReasonSuggestion).toHaveBeenCalledTimes(1);

    const stockRes = await h.callRpc<{ ai: string }>('stock/suggest', {
      legalEntityId: ENTITY_ID,
      lines: [{ documentId: DOC_ID, lineNo: 1 }],
      lang: 'vi',
    });
    expect(stockRes.ai).toBe('used');
    expect(h.spyReader.stockMatch).toHaveBeenCalledTimes(1);

    const reorderRes = await h.callRpc<{ ai: string; text: string }>('stock/reorderDraft', {
      legalEntityId: ENTITY_ID,
      items: [{ itemId: ITEM_ID, quantity: '10' }],
      lang: 'vi',
    });
    expect(reorderRes.ai).toBe('used');
    expect(h.spyReader.reorderText).toHaveBeenCalledTimes(1);

    const bankRes = await h.callRpc<{ ai: string }>('bank/accountSuggest', {
      bankLineId: LINE_ID,
    });
    expect(bankRes.ai).toBe('used');
    expect(h.spyReader.bankLineAccount).toHaveBeenCalledTimes(1);
  });

  it('keeps deterministic financeAskBooks.ask pick workflow working while kill-switch is engaged', async () => {
    const h = setupHarness(true);
    const result = await h.callRpc<{ ai: string; state: string; card: { entry: string } | null }>('financeAskBooks/ask', {
      pick: { entry: 'cash_balance', period: { kind: 'period', value: '2026-10' } },
      lang: 'vi',
    });
    expect(result.ai).toBe('picked');
    expect(result.state).toBe('card');
    expect(result.card?.entry).toBe('cash_balance');
    expect(h.seenQueries).not.toContain('finance.ly_ops.kill_switch.check');
    expect(h.totalLlmCalls()).toBe(0);
  });
});
