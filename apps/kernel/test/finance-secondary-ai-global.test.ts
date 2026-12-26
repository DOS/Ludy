// SPDX-License-Identifier: AGPL-3.0-only
// What Ly is told on a Global org in the budget alert, the advance settlement, the month close and the year end (#12645): through the
// RPC handlers, with a stand-in runtime and reader, so the currency, the regime and the pack are read from the org and passed on.
import { describe, expect, it, vi } from 'vitest';
import type { AdvanceSettleProposalRequest, BudgetAlertFacts, MonthCloseFacts, YearEndFacts } from '@ludy/agent';
import { MONTH_CLOSE_ITEMS, YEAR_END_ITEMS, type FinanceExpenseBudgets, type MonthClose, type YearEnd } from '@ludy/kernel-contract';
import type { Runtime } from '@ludy/kernel-runtime';
import type { ConversationReader } from '../src/conversations-ai.ts';
import { monthCloseFacts } from '../src/finance-month-close-ai.ts';
import { yearEndFacts } from '../src/finance-year-end-ai.ts';
import { createRpcHandler, type RpcChannels, type RpcContext } from '../src/rpc.ts';

const ORG_ID = '11111111-1111-4111-8111-111111111111';
const ENTITY_ID = '33333333-3333-4333-8333-333333333333';
const PARTY_ID = '44444444-4444-4444-8444-444444444444';
const DOC_ID = '55555555-5555-4555-8555-555555555555';
const CONTEXT: RpcContext = {
  orgSlug: 'test-org',
  user: {
    userId: '22222222-2222-4222-8222-222222222222',
    email: 'owner@example.com',
    name: 'Test Owner',
    aal: 'aal1',
    sessionId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
    mfaAt: null,
  },
};

const MONTH: MonthClose = {
  month: '2026-10',
  legalEntityId: ENTITY_ID,
  items: MONTH_CLOSE_ITEMS.map((key) => ({ key, count: 1, period: null })),
};
const YEAR: YearEnd = {
  year: 2026,
  legalEntityId: ENTITY_ID,
  over: true,
  items: YEAR_END_ITEMS.map((key) => ({ key, state: 'open' as const, waiting: false, count: 1, due: null })),
};
// The budgets read reports tt133 for an org with no books row of its own, Global ones included.
const BUDGETS: FinanceExpenseBudgets = {
  legalEntityId: ENTITY_ID,
  month: '2026-10',
  regime: 'tt133',
  chartVersion: '1',
  defaultMonthsUsed: [],
  kpis: {
    totalBudget: '1000.50',
    totalActual: '1100.75',
    totalRemaining: '-100.25',
    percentUsed: '110.0',
    warningCount: 0,
    overCount: 1,
    flaggedCount: 1,
    manualCount: 1,
    defaultCount: 0,
  },
  categories: [
    {
      category: 'payroll_bhxh',
      budget: '1000.50',
      actual: '1100.75',
      remaining: '-100.25',
      percentUsed: '110.0',
      status: 'over',
      source: 'manual',
      defaultBudget: '0',
      accountPrefixes: ['6200'],
    },
  ],
};
const CANDIDATES = {
  asOf: '2026-10-15',
  legalEntityId: ENTITY_ID,
  partyId: PARTY_ID,
  partyName: 'Alex Doe',
  openBalance: '1000.00',
  oldestDate: '2026-10-01',
  isOverdue: false,
  candidates: [
    {
      documentId: DOC_ID,
      invoiceSeries: '',
      invoiceNumber: 'INV-77',
      invoiceDate: '2026-10-10',
      supplierPartyId: PARTY_ID,
      supplierName: 'Paper Co',
      total: '400.25',
      matchReason: 'named_party',
      summary: 'Paper',
    },
  ],
  truncated: false,
};

type Pack = 'vn' | 'global';
function harness(org: { baseCurrency: string; localizationPack: Pack }, regime?: string) {
  const asked: { month?: MonthCloseFacts; year?: YearEndFacts; budget?: BudgetAlertFacts; advance?: AdvanceSettleProposalRequest } = {};
  const reader = {
    monthCloseNote: async (facts: MonthCloseFacts) => {
      asked.month = facts;
      return { kind: 'note' as const, text: 'Start with the proposals.', order: [...facts.open] };
    },
    yearEndNote: async (facts: YearEndFacts) => {
      asked.year = facts;
      return { kind: 'note' as const, text: 'Start with the balances.', order: [...facts.open] };
    },
    budgetAlertSentence: async (facts: BudgetAlertFacts) => {
      asked.budget = facts;
      return { kind: 'sentence' as const, text: 'Payroll appears to exceed the cap.' };
    },
    advanceSettleProposal: async (input: AdvanceSettleProposalRequest) => {
      asked.advance = input;
      return { aiStatus: 'ok' as const, selectedIds: [DOC_ID], note: 'Invoice INV-77 settles account 141.' };
    },
  };
  const query = vi.fn(async (name: string, _input: unknown, _ctx: unknown): Promise<unknown> => {
    switch (name) {
      case 'finance.ly_ops.kill_switch.check':
        return { stopped: false };
      case 'kernel.org.get':
        return org;
      case 'finance.books.effective':
        return { regime };
      case 'finance.month_close':
        return MONTH;
      case 'finance.year_end':
        return YEAR;
      case 'finance.expense_budgets.get':
        return BUDGETS;
      case 'finance.advance.settle_candidates':
        return CANDIDATES;
      default:
        throw new Error(`Unexpected runtime.query in test: ${name}`);
    }
  });
  const runtime = {
    installed: (mod: string) => mod === 'finance',
    forUser: async () => [{ orgId: ORG_ID, slug: 'test-org', name: 'Test Org', role: 'owner' }],
    query,
  } as unknown as Runtime;
  const none = undefined;
  const handler = createRpcHandler(runtime, none, {} as unknown as RpcChannels, none, none, none, none, none, none, none, true, reader as unknown as ConversationReader);
  const call = async (path: string, input: unknown): Promise<Record<string, unknown>> => {
    const req = new Request(`http://localhost/api/rpc/${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ json: input }),
    });
    const { response } = await handler.handle(req, { prefix: '/api/rpc', context: CONTEXT });
    if (!response) throw new Error(`no RPC handler for ${path}`);
    expect(response.status).toBe(200);
    return ((await response.json()) as { json: Record<string, unknown> }).json;
  };
  const booksReads = () => query.mock.calls.filter(([name]) => name === 'finance.books.effective').map(([, input]) => input);
  return { asked, call, booksReads, query };
}

const GLOBAL_ORG = { baseCurrency: 'USD', localizationPack: 'global' } as const;
const VN_ORG = { baseCurrency: 'VND', localizationPack: 'vn' } as const;
const MONTH_VN_ONLY = ['invoices', 'marketplace', 'vat'];
const YEAR_VN_ONLY = ['cit', 'pit', 'household_return', 'einvoice_series'];

describe('the close checklists', () => {
  it('leave the Vietnam-only items out of the facts on a Global pack, and only there', () => {
    expect(monthCloseFacts(MONTH, 'en', true).open).toEqual(MONTH_CLOSE_ITEMS.filter((key) => !MONTH_VN_ONLY.includes(key)));
    expect(yearEndFacts(YEAR, 'en', true).open).toEqual(YEAR_END_ITEMS.filter((key) => !YEAR_VN_ONLY.includes(key)));
    expect(monthCloseFacts(MONTH, 'vi').open).toEqual([...MONTH_CLOSE_ITEMS]);
    expect(yearEndFacts(YEAR, 'vi').open).toEqual([...YEAR_END_ITEMS]);
  });

  it('tell Ly the filtered items through the RPC on a Global org', async () => {
    const h = harness(GLOBAL_ORG);
    expect((await h.call('financeMonthClose/explain', { month: '2026-10', lang: 'en' })).ai).toBe('used');
    expect((await h.call('financeYearEnd/explain', { year: 2026, lang: 'en' })).ai).toBe('used');
    expect(h.asked.month?.open).toEqual(monthCloseFacts(MONTH, 'en', true).open);
    expect(h.asked.year?.open).toEqual(yearEndFacts(YEAR, 'en', true).open);
  });

  it('tell Ly every open item on a Vietnam org', async () => {
    const h = harness(VN_ORG);
    await h.call('financeMonthClose/explain', { month: '2026-10' });
    await h.call('financeYearEnd/explain', { year: 2026 });
    expect(h.asked.month?.open).toEqual([...MONTH_CLOSE_ITEMS]);
    expect(h.asked.year?.open).toEqual([...YEAR_END_ITEMS]);
  });
});

describe('the budget alert', () => {
  it('is told the currency and regime of the books at the month end on a Global org', async () => {
    const h = harness(GLOBAL_ORG, 'uk_gaap');
    const res = await h.call('financeExpenseBudgets/explain', { month: '2026-10', lang: 'en' });
    expect(res.ai).toBe('used');
    expect(res.fallbackText).toContain('Payroll & Statutory Benefits');
    expect(h.asked.budget).toMatchObject({ currency: 'USD', regime: 'uk_gaap', totalBudget: '1000.50' });
    expect(h.booksReads()).toEqual([{ legalEntityId: ENTITY_ID, date: '2026-10-31' }]);
  });

  it('reads a Global org with no books of its own as ifrs_sme, never as tt133', async () => {
    const h = harness(GLOBAL_ORG, 'tt133');
    await h.call('financeExpenseBudgets/explain', { month: '2026-10', lang: 'en' });
    expect(h.asked.budget?.regime).toBe('ifrs_sme');
  });

  it('keeps the regime of the report on a Vietnam org and reads no books', async () => {
    const h = harness(VN_ORG);
    const res = await h.call('financeExpenseBudgets/explain', { month: '2026-10', lang: 'en' });
    expect(res.fallbackText).toContain('Payroll & BHXH');
    expect(h.asked.budget).toMatchObject({ currency: 'VND', regime: 'tt133' });
    expect(h.booksReads()).toEqual([]);
  });
});

describe('the advance settlement', () => {
  it('is told the canonical codes on a Global org, and a note on account 141 is dropped', async () => {
    const h = harness(GLOBAL_ORG, 'us_gaap');
    const res = await h.call('financeStaffAdvances/proposeSettle', { partyId: PARTY_ID, language: 'en' });
    expect(h.asked.advance).toMatchObject({ currency: 'USD', regime: 'us_gaap', advanceAccountCode: '1130', payableAccountCode: '2000' });
    expect(h.booksReads()).toEqual([{ legalEntityId: ENTITY_ID, date: '2026-10-15' }]);
    expect(res).toMatchObject({ selectedIds: [DOC_ID], proposedTotal: '400.25', note: null, warnings: [{ code: 'note_dropped' }] });
  });

  it('names no code when a Global org has no books of its own, because the balance was read on the Vietnam chart', async () => {
    const h = harness(GLOBAL_ORG, 'tt133');
    await h.call('financeStaffAdvances/proposeSettle', { partyId: PARTY_ID, language: 'en' });
    expect(h.asked.advance?.regime).toBe('ifrs_sme');
    expect(h.asked.advance).not.toHaveProperty('advanceAccountCode');
    expect(h.asked.advance).not.toHaveProperty('payableAccountCode');
  });

  it('is asked as before on a Vietnam org, and its note on account 141 is kept', async () => {
    const h = harness(VN_ORG);
    const res = await h.call('financeStaffAdvances/proposeSettle', { partyId: PARTY_ID, language: 'vi' });
    expect(Object.keys(h.asked.advance ?? {}).sort()).toEqual(['candidates', 'language', 'oldestDate', 'openBalance', 'partyName']);
    expect(res.note).toBe('Invoice INV-77 settles account 141.');
  });
});

it('reads the org with the scope of the asking member', async () => {
  const h = harness(GLOBAL_ORG, 'us_gaap');
  await h.call('financeStaffAdvances/proposeSettle', { partyId: PARTY_ID, language: 'en' });
  for (const [, , ctx] of h.query.mock.calls) expect(ctx).toMatchObject({ orgId: ORG_ID, actor: { type: 'user', userId: CONTEXT.user.userId } });
});
