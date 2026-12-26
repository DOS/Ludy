// SPDX-License-Identifier: AGPL-3.0-only
// The sales coworker on the lines of a quote on the API side (#2698) with stand-ins for the reader: the model is asked once with the deal, the customer's words and the earlier lines and nothing
// else; with the org's switch for AI on customers' words off, or with the model off, the budget spent, the member too fast, the call failing or its answer refused, the answer names the state and
// gives nothing to apply, never an error; and nothing the customer wrote is logged.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AiBudgetExhaustedError, type QuoteSuggestRequest, type QuoteSuggestResult } from '@ludy/agent';
import type { QuoteSuggestSource } from '@ludy/mod-crm';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import { minutesOfDeal, quoteAi, suggestQuoteForDeal, suggestQuoteLines, type QuoteAi } from '../src/quote-ai.ts';
import { DomainError, type Runtime, type UserActor } from '@ludy/kernel-runtime';

const ORG = 'org-1';
const USER = 'user-1';
const SOURCE: QuoteSuggestSource = {
  dealTitle: 'Đơn bánh Tết',
  dealAmount: '3600000',
  partyName: 'Công ty Hoa Mai',
  wordsAllowed: true,
  messages: ['Chị cần 10 hộp bánh A giá 120k, số của chị 0912345678'],
  earlier: [{ description: 'Trà B', unit: 'hộp', unitPrice: '250000', vatRate: '8%' }],
};
const PROPOSAL: QuoteSuggestResult = { kind: 'proposal', lines: [{ description: 'Bánh A', unit: 'hộp', quantity: '10', unitPrice: '120000', priceFrom: 'message', vatRate: null }] };

type Ask = (request: QuoteSuggestRequest) => Promise<QuoteSuggestResult>;

function setup(options: { ask?: Ask | null; budget?: DraftBudget } = {}) {
  const asked: QuoteSuggestRequest[] = [];
  const ask = options.ask === undefined ? async (): Promise<QuoteSuggestResult> => PROPOSAL : options.ask;
  const ai: QuoteAi = quoteAi(
    ask
      ? {
          quoteLines: async (request) => {
            asked.push(request);
            return ask(request);
          },
        }
      : null,
    options.budget ?? new DraftBudget(),
  );
  return { ai, asked };
}

afterEach(() => vi.restoreAllMocks());

describe('suggestQuoteLines', () => {
  it('asks the model once with the deal, the words and the earlier lines, and returns the proposed lines', async () => {
    const { ai, asked } = setup();
    const answer = await suggestQuoteLines(ai, ORG, USER, SOURCE);
    expect(asked).toEqual([{ dealTitle: SOURCE.dealTitle, dealAmount: '3600000', partyName: SOURCE.partyName, messages: SOURCE.messages, earlier: SOURCE.earlier }]);
    expect(answer).toEqual({ ai: 'used', lines: [{ description: 'Bánh A', unit: 'hộp', quantity: '10', unitPrice: '120000', priceFrom: 'message', vatRate: null }] });
  });

  it('forwards active quote presets to the model only when present (#9084)', async () => {
    const { ai, asked } = setup();
    const presets = [{ name: 'Gói A', description: 'Tư vấn A', unit: 'gói', unitPrice: '500000', vatRate: '10%' }];
    await suggestQuoteLines(ai, ORG, USER, { ...SOURCE, presets });
    expect(asked[0]?.presets).toEqual(presets);
  });

  it('forwards active Finance stock items only when present and returns deterministic stock linkage (#11934)', async () => {
    const stockItems = [{ id: '0192c6a0-7b3e-7c1d-8a4f-2b9d3c5e6f11', sku: 'SKU-A1', name: 'Bánh A', unit: 'hộp', onHand: '4' }];
    const { ai, asked } = setup({
      ask: async () => ({
        kind: 'proposal',
        lines: [
          {
            description: 'Bánh A',
            unit: 'hộp',
            quantity: '10',
            unitPrice: '120000',
            priceFrom: 'message',
            vatRate: null,
            stockItemId: stockItems[0]!.id,
            stockSku: 'SKU-A1',
            stockOnHand: '4',
            stockWarning: 'low_stock',
            stockProvisional: true,
          },
        ],
      }),
    });
    const answer = await suggestQuoteLines(ai, ORG, USER, { ...SOURCE, stockItems });
    expect(asked[0]?.stockItems).toEqual(stockItems);
    expect(answer).toEqual({
      ai: 'used',
      lines: [
        {
          description: 'Bánh A',
          unit: 'hộp',
          quantity: '10',
          unitPrice: '120000',
          priceFrom: 'message',
          vatRate: null,
          stockItemId: stockItems[0]!.id,
          stockSku: 'SKU-A1',
          stockOnHand: '4',
          stockWarning: 'low_stock',
          stockProvisional: true,
        },
      ],
    });
  });

  it('sends nothing to the model while the org\'s switch for AI on customers\' words is off', async () => {
    const { ai, asked } = setup();
    expect(await suggestQuoteLines(ai, ORG, USER, { ...SOURCE, wordsAllowed: false, messages: [] })).toEqual({ ai: 'words_off', lines: [] });
    expect(asked).toEqual([]);
  });

  it('adds the minutes of the deal\'s meetings to the request, and asks with them alone when there are no messages', async () => {
    const { ai, asked } = setup();
    await suggestQuoteLines(ai, ORG, USER, SOURCE, async () => ['Chốt 20 bộ quà Tết']);
    expect(asked[0]?.minutes).toEqual(['Chốt 20 bộ quà Tết']);
    expect(await suggestQuoteLines(ai, ORG, USER, { ...SOURCE, messages: [] }, async () => ['Chốt 20 bộ quà Tết'])).toMatchObject({ ai: 'used' });
    expect(asked).toHaveLength(2);
  });

  it('reads no minutes while the org\'s switch is off, the model is off or the member is busy, and gives the budget back when there is nothing to read', async () => {
    const read = vi.fn(async () => ['Chốt 20 bộ quà Tết']);
    const { ai, asked } = setup();
    expect(await suggestQuoteLines(ai, ORG, USER, { ...SOURCE, wordsAllowed: false, messages: [] }, read)).toEqual({ ai: 'words_off', lines: [] });
    expect(await suggestQuoteLines(setup({ ask: null }).ai, ORG, USER, SOURCE, read)).toEqual({ ai: 'off', lines: [] });
    expect(read).not.toHaveBeenCalled();
    expect(asked).toEqual([]);
    // Busy: a ticket is held, so a second ask is refused before it reads anything.
    let release: () => void = () => undefined;
    const slow = setup({ ask: () => new Promise((resolve) => (release = () => resolve(PROPOSAL))) });
    const first = suggestQuoteLines(slow.ai, ORG, USER, SOURCE, read);
    await vi.waitFor(() => expect(slow.asked).toHaveLength(1));
    read.mockClear();
    expect(await suggestQuoteLines(slow.ai, ORG, USER, SOURCE, read)).toEqual({ ai: 'busy', lines: [] });
    expect(read).not.toHaveBeenCalled();
    release();
    await first;
    // Nothing said in a conversation or a meeting: no model call, and the ticket is released, so the next ask is not busy.
    const none = setup();
    expect(await suggestQuoteLines(none.ai, ORG, USER, { ...SOURCE, messages: [] }, async () => [])).toEqual({ ai: 'no_text', lines: [] });
    expect(none.asked).toEqual([]);
    expect(await suggestQuoteLines(none.ai, ORG, USER, SOURCE)).toMatchObject({ ai: 'used' });
  });

  it('works as it does with AI off when the deployment has no model', async () => {
    const { ai } = setup({ ask: null });
    expect(await suggestQuoteLines(ai, ORG, USER, SOURCE)).toEqual({ ai: 'off', lines: [] });
  });

  it('says there is nothing to read when the customer has written nothing, without a call', async () => {
    const { ai, asked } = setup();
    expect(await suggestQuoteLines(ai, ORG, USER, { ...SOURCE, messages: [] })).toEqual({ ai: 'no_text', lines: [] });
    expect(asked).toEqual([]);
  });

  it('names a spent AI budget, a failing call and a refused answer, and gives nothing to apply', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(await suggestQuoteLines(setup({ ask: async () => Promise.reject(new AiBudgetExhaustedError('org', null)) }).ai, ORG, USER, SOURCE)).toEqual({ ai: 'budget', lines: [] });
    expect(await suggestQuoteLines(setup({ ask: async () => Promise.reject(new Error('boom')) }).ai, ORG, USER, SOURCE)).toEqual({ ai: 'failed', lines: [] });
    expect(await suggestQuoteLines(setup({ ask: async () => ({ kind: 'none', code: 'FIGURES' }) }).ai, ORG, USER, SOURCE)).toEqual({ ai: 'refused', lines: [] });
  });

  it('refuses a second ask of the same member while one runs, and releases the slot afterwards', async () => {
    let release: () => void = () => undefined;
    const { ai } = setup({ ask: () => new Promise((resolve) => (release = () => resolve(PROPOSAL))) });
    const first = suggestQuoteLines(ai, ORG, USER, SOURCE);
    expect(await suggestQuoteLines(ai, ORG, USER, SOURCE)).toEqual({ ai: 'busy', lines: [] });
    release();
    expect((await first).ai).toBe('used');
    expect((await suggestQuoteLines(setup().ai, ORG, USER, SOURCE)).ai).toBe('used');
  });

  it('logs a code or an error name, never what the customer wrote or the model answered', async () => {
    const logged: string[] = [];
    vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => void logged.push(args.map(String).join(' ')));
    await suggestQuoteLines(setup({ ask: async () => ({ kind: 'none', code: 'LINK' }) }).ai, ORG, USER, SOURCE);
    await suggestQuoteLines(setup({ ask: async () => Promise.reject(new Error('0912345678 Bánh A')) }).ai, ORG, USER, SOURCE);
    expect(logged.join('\n')).not.toMatch(/0912345678|Bánh A|Hoa Mai/);
    expect(logged.length).toBe(2);
  });
});

describe('minutesOfDeal', () => {
  const ACTOR = { userId: USER } as unknown as UserActor;
  const runtimeOf = (installed: boolean, query: () => Promise<unknown>): Runtime => ({ installed: () => installed, query }) as unknown as Runtime;

  it('reads the lines of the Meetings query as the member and gives their text', async () => {
    const query = vi.fn(async () => ({ lines: [{ kind: 'summary', text: 'Tóm tắt' }, { kind: 'decision', text: 'Chốt 20 bộ' }] }));
    const runtime = runtimeOf(true, query);
    expect(await minutesOfDeal(runtime, ORG, ACTOR, 'deal-1')).toEqual(['Tóm tắt', 'Chốt 20 bộ']);
    expect(query).toHaveBeenCalledWith('meetings.deal.minutes_excerpt', { dealId: 'deal-1' }, { actor: ACTOR, orgId: ORG });
  });

  it('reads nothing when Meetings is not installed', async () => {
    const query = vi.fn();
    expect(await minutesOfDeal(runtimeOf(false, query), ORG, ACTOR, 'deal-1')).toEqual([]);
    expect(query).not.toHaveBeenCalled();
  });

  it('goes on without minutes when the member is refused, and names the code, never the text', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const runtime = runtimeOf(true, async () => Promise.reject(new DomainError('FORBIDDEN', 403, 'no')));
    expect(await minutesOfDeal(runtime, ORG, ACTOR, 'deal-1')).toEqual([]);
    expect(log).toHaveBeenCalledWith('[quote-ai] minutes not read: FORBIDDEN');
  });

  it('does not hide a bug: an error that is not a domain error is thrown', async () => {
    await expect(minutesOfDeal(runtimeOf(true, async () => Promise.reject(new Error('boom'))), ORG, ACTOR, 'deal-1')).rejects.toThrow('boom');
  });
});

describe('the ticket of a suggestion that made no model call', () => {
  const budgetWith = () => {
    const calls = { release: 0, refund: 0 };
    const budget = { take: () => ({ allowed: true as const, release: () => void (calls.release += 1), refund: () => void (calls.refund += 1) }) } as unknown as DraftBudget;
    return { calls, budget };
  };

  it('is refunded as well as released when the minutes cannot be read, and when there is nothing to read', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const failing = budgetWith();
    const ai = quoteAi({ quoteLines: async () => PROPOSAL }, failing.budget);
    expect(await suggestQuoteLines(ai, ORG, USER, SOURCE, async () => Promise.reject(new Error('boom')))).toEqual({ ai: 'failed', lines: [] });
    expect(failing.calls).toEqual({ release: 1, refund: 1 });
    const empty = budgetWith();
    expect(await suggestQuoteLines(quoteAi({ quoteLines: async () => PROPOSAL }, empty.budget), ORG, USER, { ...SOURCE, messages: [] }, async () => [])).toEqual({ ai: 'no_text', lines: [] });
    expect(empty.calls).toEqual({ release: 1, refund: 1 });
    // A call that was made is released and never refunded.
    const used = budgetWith();
    expect(await suggestQuoteLines(quoteAi({ quoteLines: async () => PROPOSAL }, used.budget), ORG, USER, SOURCE, async () => [])).toMatchObject({ ai: 'used' });
    expect(used.calls).toEqual({ release: 1, refund: 0 });
  });
});

describe('suggestQuoteForDeal (the route)', () => {
  const ACTOR = { userId: USER } as unknown as UserActor;
  const route = (source: QuoteSuggestSource, ai: QuoteAi) => {
    const names: string[] = [];
    const runtime = {
      installed: () => true,
      query: async (name: string) => {
        names.push(name);
        return name === 'crm.quote.suggest_source' ? source : { lines: [{ kind: 'decision', text: 'Chốt 20 bộ' }] };
      },
    } as unknown as Runtime;
    return { names, run: () => suggestQuoteForDeal(runtime, ai, ORG, ACTOR, { dealId: 'deal-1' }) };
  };

  it('asks for the minutes of the deal only once the suggestion goes on: after the source, with the model on and the switch on', async () => {
    const { ai, asked } = (() => {
      const asked: QuoteSuggestRequest[] = [];
      return { asked, ai: quoteAi({ quoteLines: async (request) => (asked.push(request), PROPOSAL) }, new DraftBudget()) };
    })();
    const { names, run } = route(SOURCE, ai);
    expect(await run()).toMatchObject({ ai: 'used' });
    expect(names).toEqual(['crm.quote.suggest_source', 'meetings.deal.minutes_excerpt']);
    expect(asked[0]?.minutes).toEqual(['Chốt 20 bộ']);
  });

  it('makes no query for minutes while the member is busy', async () => {
    const busy = quoteAi({ quoteLines: async () => PROPOSAL }, { take: () => ({ allowed: false, retryAfterSeconds: 5, reason: 'user' }) } as unknown as DraftBudget);
    const { names, run } = route(SOURCE, busy);
    expect(await run()).toEqual({ ai: 'busy', lines: [] });
    expect(names).toEqual(['crm.quote.suggest_source']);
  });

  it('makes no query for minutes while the org\'s switch is off or the deployment has no model', async () => {
    const off = route({ ...SOURCE, wordsAllowed: false, messages: [] }, setup().ai);
    expect(await off.run()).toEqual({ ai: 'words_off', lines: [] });
    expect(off.names).toEqual(['crm.quote.suggest_source']);
    const noModel = route(SOURCE, setup({ ask: null }).ai);
    expect(await noModel.run()).toEqual({ ai: 'off', lines: [] });
    expect(noModel.names).toEqual(['crm.quote.suggest_source']);
  });
});
