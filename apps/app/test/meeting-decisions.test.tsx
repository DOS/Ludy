// SPDX-License-Identifier: AGPL-3.0-only
// Mounted DOM + SSR tests for MeetingDecisions and MeetingDecisionsAsk (#6257 slice 1 & slice 2):
// LoadError rendering, w-full filter selects, AI-off hiding, AiActionButton blocked state, active ask with scope filter pass-through,
// answered citation chips (/$slug/meetings/$id), HTML escaping, none/failed + hits fallback, and vi/en i18n parity.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DECISIONS_PAGE_DEFAULT, type AskStatus, type DecisionAskAnswer, type DecisionAskInput, type DecisionRegister, type DecisionRegisterInput } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const DEAL_ID = '00000000-0000-4000-8000-0000000000d1';
const PROJECT_ID = '00000000-0000-4000-8000-0000000000a1';
const SERIES_ID = '00000000-0000-4000-8000-0000000000b1';
const MEETING_ID = '00000000-0000-4000-8000-0000000000c1';
const MEETING_ID_2 = '00000000-0000-4000-8000-0000000000c2';

type MockMeter = { aiOn: boolean; state: 'none' | 'ok' | 'warn' | 'stop'; percent: number | null; scope: string | null; resetAt: string };

const state = vi.hoisted(() => ({
  queryClient: null as unknown as QueryClient,
  listCalls: [] as DecisionRegisterInput[],
  listHandler: null as null | ((input: DecisionRegisterInput) => Promise<DecisionRegister>),
  askStatus: null as AskStatus | null,
  aiMeter: null as MockMeter | null,
  askCalls: [] as DecisionAskInput[],
  askHandler: null as null | ((input: DecisionAskInput) => Promise<DecisionAskAnswer>),
  dealGetCalls: 0,
  projectGetCalls: 0,
  toasts: [] as Array<{ message: string; tone?: string }>,
}));

vi.mock('../src/lib/toast.ts', () => ({
  toast: (message: string, tone?: string) => {
    state.toasts.push({ message, tone });
  },
}));

vi.mock('@tanstack/react-router', async () => {
  const { createElement } = await import('react');
  return {
    Link: ({
      children,
      to,
      params,
      ...rest
    }: {
      children?: ReactNode;
      to: string;
      params?: Record<string, string>;
    } & Record<string, unknown>) =>
      createElement('a', { href: to.replace('$slug', params?.slug ?? '').replace('$id', params?.id ?? ''), ...rest }, children),
  };
});

vi.mock('../src/lib/org-modules.ts', () => ({
  installedModules: () => ['kernel', 'crm', 'projects', 'meetings'],
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.queryClient = new QC({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  const makeApi = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: Record<string, unknown> }) => {
            const route = path.join('.');
            const key = opts?.input === undefined ? path : [...path, opts.input];
            return {
              queryKey: key,
              queryFn: async () => {
                if (route === 'meetings.decisions.list') {
                  const input = (opts?.input ?? {}) as DecisionRegisterInput;
                  state.listCalls.push(input);
                  if (!state.listHandler) throw new Error('missing listHandler');
                  return state.listHandler(input);
                }
                if (route === 'meetings.ask.status') {
                  return state.askStatus;
                }
                if (route === 'ai.meter') {
                  return state.aiMeter;
                }
                if (route === 'crm.deals.get') {
                  state.dealGetCalls += 1;
                  return { id: DEAL_ID, title: 'Gói triển khai Q4', partyName: 'Công ty Hoa Sen' };
                }
                if (route === 'projects.get') {
                  state.projectGetCalls += 1;
                  return { id: PROJECT_ID, name: 'Dự án Chuyển đổi số' };
                }
                return null;
              },
            };
          };
        }
        if (prop === 'call') {
          return async (input: unknown) => {
            const route = path.join('.');
            if (route === 'meetings.decisions.ask') {
              const typed = input as DecisionAskInput;
              state.askCalls.push(typed);
              if (!state.askHandler) throw new Error('missing askHandler');
              return state.askHandler(typed);
            }
            return null;
          };
        }
        if (prop === 'key') return () => path;
        return makeApi([...path, prop]);
      },
    });
  return {
    orpc: makeApi([]),
    queryClient: state.queryClient,
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
    takeOrgLeftNotice: () => null,
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { I18nProvider } = await import('../src/i18n/provider.tsx');
const { setActiveLocale } = await import('../src/i18n/runtime.ts');
const { orpc } = await import('../src/lib/api.ts');
const { MeetingDecisions } = await import('../src/components/meeting-decisions.tsx');
const { DecisionAskResult, MeetingDecisionsAsk } = await import('../src/components/meeting-decisions-ask.tsx');

const SAMPLE_REGISTER: DecisionRegister = {
  rows: [
    {
      meetingId: MEETING_ID,
      meetingTitle: 'Họp giao ban tuần 12',
      heldAt: '2026-12-01T02:00:00.000Z',
      heldOn: '2026-12-01',
      seriesId: SERIES_ID,
      position: 1,
      text: 'Chốt chiết khấu 5% cho hợp đồng năm.',
    },
  ],
  hasMore: false,
  series: [{ seriesId: SERIES_ID, title: 'Giao ban tuần', meetings: 2 }],
  deals: [DEAL_ID],
  projects: [PROJECT_ID],
  dealOptions: [{ id: DEAL_ID, name: 'Gói triển khai Q4 (Công ty Hoa Sen)' }],
  projectOptions: [{ id: PROJECT_ID, name: 'Dự án Chuyển đổi số' }],
};

async function flushAsync(): Promise<void> {
  for (let i = 0; i < 8; i += 1) await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 10));
}

async function waitUntil(predicate: () => boolean, label: string, maxAttempts = 60): Promise<void> {
  for (let i = 0; i < maxAttempts; i += 1) {
    if (predicate()) return;
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 2));
    });
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

const valueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;

function typeTextarea(node: FakeDomNode, nextValue: string): void {
  valueSetter.call(node, nextValue);
  node.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
}

function setSelectValue(node: FakeDomNode, nextValue: string): void {
  for (const opt of node.querySelectorAll('option')) {
    opt.selected = opt.value === nextValue;
  }
  node.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
}

function clickNode(node: FakeDomNode): void {
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

function submitForm(node: FakeDomNode): void {
  node.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
}

const ON_STATUS: AskStatus = { enabled: true, reason: null, estimate: { inputTokens: 6800, outputTokens: 600, cost: '0.0294' } };
const OK_METER: MockMeter = { aiOn: true, state: 'ok', percent: 40, scope: null, resetAt: '2026-12-31T00:00:00.000Z' };

describe('MeetingDecisions DOM behavior (#6257)', () => {
  const domHarness = createScopedDomHarness();

  beforeEach(() => {
    state.queryClient.clear();
    state.listCalls = [];
    state.listHandler = async () => SAMPLE_REGISTER;
    state.askStatus = null;
    state.aiMeter = null;
    state.askCalls = [];
    state.askHandler = null;
    state.dealGetCalls = 0;
    state.projectGetCalls = 0;
    state.toasts = [];
  });

  afterEach(async () => {
    setActiveLocale('vi');
    await domHarness.teardownScopedDom();
  });

  async function mountDecisions(locale: 'en' | 'vi' = 'vi'): Promise<FakeDomNode> {
    const body = domHarness.installScopedDom();
    setActiveLocale(locale);
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    await act(async () => {
      root.render(
        <QueryClientProvider client={state.queryClient}>
          <I18nProvider>
            <MeetingDecisions slug="acme" />
          </I18nProvider>
        </QueryClientProvider>,
      );
      await flushAsync();
    });
    return container;
  }

  // #7571, #7574: a card of a series past the filter list is still named, a ninth typed word is said to be ignored, and the register says when the pages stop short.
  it('names a card whose series is not in the filter list, says a ninth word is ignored, and says when the pages stop short', async () => {
    const OLD_SERIES = '00000000-0000-4000-8000-0000000000b9';
    state.listHandler = async () => ({
      ...SAMPLE_REGISTER,
      rows: [{ ...SAMPLE_REGISTER.rows[0]!, seriesId: OLD_SERIES }],
      series: [],
      rowSeries: [{ seriesId: OLD_SERIES, title: 'Chuỗi cũ hơn ba mươi chuỗi', meetings: 1 }],
      capped: true,
    });
    const container = await mountDecisions('vi');
    await waitUntil(() => container.querySelector('[data-testid="decision-card"]') !== null, 'card');
    expect(container.querySelector('[data-testid="decision-card"]')?.textContent).toContain('Chuỗi cũ hơn ba mươi chuỗi');
    expect(container.querySelector('[data-testid="decisions-capped"]')?.textContent).toBe(viMessages.meetings.decisions.capped);
    // Eight different words: no hint; a ninth: the hint.
    const input = container.querySelector('[data-testid="decisions-q"]');
    expect(container.querySelector('[data-testid="decisions-words-max"]')).toBeNull();
    await act(async () => {
      if (input) typeTextarea(input, 'a b c d e f g h');
      await flushAsync();
    });
    expect(container.querySelector('[data-testid="decisions-words-max"]')).toBeNull();
    await act(async () => {
      if (input) typeTextarea(input, 'a b c d e f g h i');
      await flushAsync();
    });
    expect(container.querySelector('[data-testid="decisions-words-max"]')?.textContent).toBe(viMessages.meetings.decisions.search.wordsMax.replace('{count}', '8'));
    // The same word twice is one word.
    await act(async () => {
      if (input) typeTextarea(input, 'a a a a a a a a a b');
      await flushAsync();
    });
    expect(container.querySelector('[data-testid="decisions-words-max"]')).toBeNull();
  });

  it('renders decisions and full-width filter NativeSelects in vi and en', async () => {
    for (const [locale, expectedTitle, expectedSubmit] of [
      ['vi', viMessages.meetings.decisions.title, viMessages.meetings.decisions.search.submit],
      ['en', en.meetings.decisions.title, en.meetings.decisions.search.submit],
    ] as const) {
      state.queryClient.clear();
      const container = await mountDecisions(locale);
      await waitUntil(() => container.querySelector('[data-testid="decision-card"]') !== null, `cards (${locale})`);
      expect(container.textContent).toContain(expectedTitle);
      expect(container.textContent).toContain(expectedSubmit);
      expect(container.textContent).toContain('Chốt chiết khấu 5% cho hợp đồng năm.');

      await waitUntil(
        () =>
          container.querySelector('[data-testid="decisions-deal"]') !== null &&
          container.querySelector('[data-testid="decisions-project"]') !== null,
        `deal and project selects (${locale})`,
      );
      for (const testId of ['decisions-series', 'decisions-deal', 'decisions-project']) {
        const select = container.querySelector(`[data-testid="${testId}"]`);
        expect(select).not.toBeNull();
        const wrapper = select?.parentNode;
        expect(wrapper?.className).toContain('w-full');
      }
      expect(container.querySelector('[data-testid="decisions-deal"]')?.textContent).toContain('Gói triển khai Q4 (Công ty Hoa Sen)');
      expect(container.querySelector('[data-testid="decisions-project"]')?.textContent).toContain('Dự án Chuyển đổi số');
      // Zero per-row useQueries waterfall: deal and project titles come directly from decisions.list.
      expect(state.dealGetCalls).toBe(0);
      expect(state.projectGetCalls).toBe(0);
      await domHarness.teardownScopedDom();
    }
  });

  it('omits deal and project filter selects when server returns empty options (e.g. off-module or deleted links)', async () => {
    state.listHandler = async () => ({ ...SAMPLE_REGISTER, dealOptions: [], projectOptions: [] });
    const container = await mountDecisions('vi');
    await waitUntil(() => container.querySelector('[data-testid="decision-card"]') !== null, 'cards with empty options');
    expect(container.querySelector('[data-testid="decisions-series"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="decisions-deal"]')).toBeNull();
    expect(container.querySelector('[data-testid="decisions-project"]')).toBeNull();
    expect(state.dealGetCalls).toBe(0);
    expect(state.projectGetCalls).toBe(0);
  });

  it('renders LoadError on initial failure and recovers on Retry in vi and en', async () => {
    for (const [locale, retryLabel] of [
      ['vi', viMessages.common.retry],
      ['en', en.common.retry],
    ] as const) {
      state.queryClient.clear();
      let fail = true;
      state.listHandler = async () => {
        if (fail) throw new Error('network down');
        return SAMPLE_REGISTER;
      };
      const container = await mountDecisions(locale);
      await waitUntil(() => container.querySelector('[data-testid="load-error"]') !== null, `initial load-error (${locale})`);
      expect(container.querySelector('[data-testid="load-error"]')?.textContent).toContain('network down');
      const retryBtn = container.querySelector('[data-testid="load-error-retry"]');
      expect(retryBtn?.textContent).toBe(retryLabel);

      fail = false;
      await act(async () => {
        if (retryBtn) clickNode(retryBtn);
        await flushAsync();
      });
      await waitUntil(() => container.querySelector('[data-testid="decision-card"]') !== null, `recovered (${locale})`);
      expect(container.querySelector('[data-testid="load-error"]')).toBeNull();
      await domHarness.teardownScopedDom();
    }
  });

  it('renders LoadError when a filter change fails even though keepPreviousData keeps prior data truthy', async () => {
    let failFiltered = false;
    state.listHandler = async (input) => {
      if (input.seriesId && failFiltered) {
        throw new Error('filter query failed');
      }
      return SAMPLE_REGISTER;
    };

    const container = await mountDecisions('vi');
    await waitUntil(() => container.querySelector('[data-testid="decision-card"]') !== null, 'initial cards');

    failFiltered = true;
    const seriesSelect = container.querySelector('[data-testid="decisions-series"]');
    expect(seriesSelect).not.toBeNull();
    await act(async () => {
      if (seriesSelect) setSelectValue(seriesSelect, SERIES_ID);
      await flushAsync();
    });

    await waitUntil(() => container.querySelector('[data-testid="load-error"]') !== null, 'filter load-error');
    expect(container.querySelector('[data-testid="load-error"]')?.textContent).toContain('filter query failed');
    expect(container.querySelector('[data-testid="decision-list"]')).toBeNull();
    expect(container.querySelector('[data-testid="decision-region"]')?.textContent).not.toContain('Chốt chiết khấu 5% cho hợp đồng năm.');

    failFiltered = false;
    const retryBtn = container.querySelector('[data-testid="load-error-retry"]');
    expect(retryBtn?.textContent).toBe(viMessages.common.retry);
    await act(async () => {
      if (retryBtn) clickNode(retryBtn);
      await flushAsync();
    });

    await waitUntil(() => container.querySelector('[data-testid="decision-list"]') !== null, 'recovered list after retry');
    expect(container.querySelector('[data-testid="load-error"]')).toBeNull();
  });

  it('hides MeetingDecisionsAsk when AI status is missing, off, or noModel, while keeping register search visible', async () => {
    for (const [askStatus, meter] of [
      [null, null],
      [{ enabled: false, reason: 'off', estimate: null }, OK_METER],
      [ON_STATUS, { ...OK_METER, aiOn: false, state: 'none', percent: null }],
    ] as const) {
      state.queryClient.clear();
      state.askStatus = askStatus;
      state.aiMeter = meter;
      const container = await mountDecisions('vi');
      await waitUntil(() => container.querySelector('[data-testid="decision-card"]') !== null, 'register cards');
      expect(container.querySelector('[data-testid="meeting-decisions-ask"]')).toBeNull();
      expect(container.querySelector('form[role="search"]')).not.toBeNull();
      await domHarness.teardownScopedDom();
    }
  });

  it('renders blocked AiActionButton and status text for forbidden, paused, and budget without calling decisions.ask', async () => {
    for (const [askStatus, meter, expectedKey] of [
      [{ enabled: false, reason: 'forbidden', estimate: null }, OK_METER, 'forbidden'],
      [{ enabled: false, reason: 'paused', estimate: null }, OK_METER, 'paused'],
      [{ enabled: false, reason: 'budget', estimate: null }, OK_METER, 'budget'],
      [ON_STATUS, { ...OK_METER, state: 'stop', percent: 100 }, 'budget'],
    ] as const) {
      state.queryClient.clear();
      state.askCalls = [];
      state.toasts = [];
      state.askStatus = askStatus;
      state.aiMeter = meter;
      const container = await mountDecisions('vi');
      await waitUntil(() => container.querySelector('[data-testid="meeting-decisions-ask"]') !== null, `ask box (${expectedKey})`);
      const submitBtn = container.querySelector('[data-testid="decision-ask-submit"]');
      expect(submitBtn?.getAttribute('aria-disabled')).toBe('true');
      expect(submitBtn?.getAttribute('data-ai-blocked')).toBe('screen');
      expect(submitBtn?.className).toContain('max-md:min-h-11');
      const statusNode = container.querySelector('[data-testid="decision-ask-blocked"]');
      expect(statusNode?.getAttribute('role')).toBe('status');
      expect(statusNode?.textContent).toBe(viMessages.meetings.ask.blocked[expectedKey]);

      const textarea = container.querySelector('[data-testid="decision-ask-input"]');
      expect(textarea).not.toBeNull();
      await act(async () => {
        if (textarea) typeTextarea(textarea, 'Chiết khấu bao nhiêu?');
        if (submitBtn) clickNode(submitBtn);
        await flushAsync();
      });
      expect(state.askCalls).toEqual([]);
      expect(state.toasts.length).toBeGreaterThan(0);
      await domHarness.teardownScopedDom();
    }
  });

  it('mounts ask box above search form, passes active scope filters, renders /$slug/meetings/$id chips, and clears state', async () => {
    state.askStatus = ON_STATUS;
    state.aiMeter = OK_METER;
    state.askHandler = async () => ({
      state: 'answered',
      errorCode: null,
      sentences: [
        { text: 'Chốt chiết khấu 5% cho hợp đồng năm.', sources: [0] },
        { text: 'Bắt đầu áp dụng từ tháng 12.', sources: [1, 0] },
      ],
      sources: [
        SAMPLE_REGISTER.rows[0]!,
        { ...SAMPLE_REGISTER.rows[0]!, meetingId: MEETING_ID_2, meetingTitle: 'Họp quý 4', heldAt: '2026-12-02T02:00:00.000Z', heldOn: '2026-12-02', position: 2 },
      ],
      hits: [],
      dropped: 1,
    });

    const container = await mountDecisions('vi');
    await waitUntil(() => container.querySelector('[data-testid="meeting-decisions-ask"]') !== null, 'active ask box');
    const section = container.querySelector('[data-testid="meeting-decisions"]');
    const askIdx = section?.childNodes.findIndex((n) => n.getAttribute('data-testid') === 'meeting-decisions-ask') ?? -1;
    const searchIdx = section?.childNodes.findIndex((n) => n.getAttribute('role') === 'search') ?? -1;
    expect(askIdx).toBeGreaterThan(-1);
    expect(searchIdx).toBeGreaterThan(askIdx);

    // Select active scope filters in the register before asking.
    await waitUntil(() => container.querySelector('[data-testid="decisions-deal"]') !== null, 'deal select');
    const seriesSelect = container.querySelector('[data-testid="decisions-series"]');
    const dealSelect = container.querySelector('[data-testid="decisions-deal"]');
    expect(seriesSelect).not.toBeNull();
    expect(dealSelect).not.toBeNull();
    await act(async () => {
      if (seriesSelect) setSelectValue(seriesSelect, SERIES_ID);
      if (dealSelect) setSelectValue(dealSelect, DEAL_ID);
      await flushAsync();
    });

    const textarea = container.querySelector('[data-testid="decision-ask-input"]');
    const askForm = container.querySelector('[data-testid="meeting-decisions-ask"]')?.querySelector('form') ?? null;
    expect(textarea).not.toBeNull();
    expect(askForm).not.toBeNull();
    expect(textarea?.getAttribute('maxlength') ?? textarea?.getAttribute('maxLength')).toBe('300');
    expect(container.querySelector('[data-testid="decision-ask-budget"]')?.textContent).toContain('60%');

    await act(async () => {
      if (textarea) typeTextarea(textarea, 'Chiết khấu hợp đồng năm bao nhiêu?');
    });
    await act(async () => {
      if (askForm) submitForm(askForm);
      await flushAsync();
    });

    await waitUntil(() => container.querySelector('[data-testid="decision-ask-answer"]') !== null, 'ask answer');
    expect(state.askCalls).toEqual([{ question: 'Chiết khấu hợp đồng năm bao nhiêu?', seriesId: SERIES_ID, dealId: DEAL_ID }]);

    const sentences = container.querySelectorAll('[data-testid="decision-ask-sentence"]');
    expect(sentences).toHaveLength(2);
    const chips = container.querySelectorAll('[data-testid="decision-ask-chip"]');
    expect(chips).toHaveLength(3);
    expect(chips[0]?.getAttribute('href')).toBe(`/acme/meetings/${MEETING_ID}`);
    expect(chips[0]?.className).toContain('max-md:min-h-11');
    expect(chips[1]?.getAttribute('href')).toBe(`/acme/meetings/${MEETING_ID_2}`);
    expect(container.textContent).toContain('Đã bỏ 1 câu');
    expect(container.textContent).toContain(viMessages.meetings.decisions.ask.private);

    const clearBtn = container.querySelector('[data-testid="decision-ask-clear"]');
    expect(clearBtn?.className).toContain('max-md:min-h-11');
    await act(async () => {
      if (clearBtn) clickNode(clearBtn);
      await flushAsync();
    });
    expect(container.querySelector('[data-testid="decision-ask-answer"]')).toBeNull();
  });
});

describe('the answer follows the scope filters, and a long series title wraps (#7572, #7573)', () => {
  const domHarness = createScopedDomHarness();
  const LONG_TITLE = 'Giao ban định kỳ hằng tuần của cả khối kinh doanh và chăm sóc khách hàng khu vực phía Nam';

  beforeEach(() => {
    state.queryClient.clear();
    state.listCalls = [];
    state.listHandler = async () => ({ ...SAMPLE_REGISTER, series: [{ seriesId: SERIES_ID, title: LONG_TITLE, meetings: 2 }] });
    state.askStatus = ON_STATUS;
    state.aiMeter = OK_METER;
    state.askCalls = [];
    state.askHandler = async () => ({ state: 'answered', errorCode: null, sentences: [{ text: 'Chốt chiết khấu 5% cho hợp đồng năm.', sources: [0] }], sources: [SAMPLE_REGISTER.rows[0]!], hits: [], dropped: 0 });
    state.toasts = [];
  });

  afterEach(async () => {
    setActiveLocale('vi');
    await domHarness.teardownScopedDom();
  });

  async function mount(): Promise<FakeDomNode> {
    const body = domHarness.installScopedDom();
    setActiveLocale('vi');
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    await act(async () => {
      root.render(
        <QueryClientProvider client={state.queryClient}>
          <I18nProvider>
            <MeetingDecisions slug="acme" />
          </I18nProvider>
        </QueryClientProvider>,
      );
      await flushAsync();
    });
    return container;
  }

  it('drops the answer when a scope filter changes, and keeps it while the filters stay the same', async () => {
    const container = await mount();
    await waitUntil(() => container.querySelector('[data-testid="decisions-series"]') !== null && container.querySelector('[data-testid="meeting-decisions-ask"]') !== null, 'filters and ask box');
    const seriesSelect = container.querySelector('[data-testid="decisions-series"]');
    await act(async () => {
      if (seriesSelect) setSelectValue(seriesSelect, SERIES_ID);
      await flushAsync();
    });
    const textarea = container.querySelector('[data-testid="decision-ask-input"]');
    const askForm = container.querySelector('[data-testid="meeting-decisions-ask"]')?.querySelector('form') ?? null;
    await act(async () => {
      if (textarea) typeTextarea(textarea, 'Chiết khấu hợp đồng năm bao nhiêu?');
    });
    await act(async () => {
      if (askForm) submitForm(askForm);
      await flushAsync();
    });
    await waitUntil(() => container.querySelector('[data-testid="decision-ask-answer"]') !== null, 'answer under the series');
    expect(state.askCalls).toEqual([{ question: 'Chiết khấu hợp đồng năm bao nhiêu?', seriesId: SERIES_ID }]);
    // A re-render with the same filters keeps the answer.
    await act(async () => {
      await flushAsync();
    });
    expect(container.querySelector('[data-testid="decision-ask-answer"]')).not.toBeNull();
    // Another series (here: none) is another register: the answer about the first one is gone.
    await act(async () => {
      if (seriesSelect) setSelectValue(seriesSelect, '');
      await flushAsync();
    });
    await waitUntil(() => container.querySelector('[data-testid="decision-ask-answer"]') === null, 'answer cleared after the filter changed');
  });

  it('draws the series badge so it can wrap inside the card instead of widening it', async () => {
    const container = await mount();
    await waitUntil(() => container.querySelector('[data-testid="decision-series-badge"]') !== null, 'series badge');
    const badge = container.querySelector('[data-testid="decision-series-badge"]');
    expect(badge?.textContent).toContain(LONG_TITLE);
    for (const cls of ['max-w-full', 'whitespace-normal', 'break-words', 'h-auto']) expect(badge?.className, cls).toContain(cls);
    expect(badge?.className).not.toContain('whitespace-nowrap');
  });
});

describe('MeetingDecisionsAsk SSR, escaping, fallbacks, and i18n parity (#6257 slice 2)', () => {
  function renderSsr(node: ReactNode, locale: 'en' | 'vi' = 'en'): string {
    setActiveLocale(locale);
    return renderToStaticMarkup(
      <QueryClientProvider client={state.queryClient}>
        <I18nProvider>{node}</I18nProvider>
      </QueryClientProvider>,
    );
  }

  beforeEach(() => {
    state.queryClient.clear();
  });

  afterEach(() => {
    setActiveLocale('vi');
  });

  it('renders SSR states in vi and en: hidden on off/noModel, blocked on paused, active estimate, and chips', () => {
    const statusKey = orpc.meetings.ask.status.queryOptions({ input: {} }).queryKey;
    const meterKey = orpc.ai.meter.queryOptions({ input: { module: 'meetings' } }).queryKey;

    state.queryClient.setQueryData(statusKey, { enabled: false, reason: 'off', estimate: null });
    expect(renderSsr(<MeetingDecisionsAsk slug="acme" filters={{ seriesId: '', dealId: '', projectId: '', from: '', to: '' }} />, 'en')).toBe('');

    state.queryClient.clear();
    state.queryClient.setQueryData(statusKey, ON_STATUS);
    state.queryClient.setQueryData(meterKey, { ...OK_METER, aiOn: false, state: 'none', percent: null });
    expect(renderSsr(<MeetingDecisionsAsk slug="acme" filters={{ seriesId: '', dealId: '', projectId: '', from: '', to: '' }} />, 'vi')).toBe('');

    state.queryClient.clear();
    state.queryClient.setQueryData(statusKey, { enabled: false, reason: 'paused', estimate: null });
    const pausedHtml = renderSsr(<MeetingDecisionsAsk slug="acme" filters={{ seriesId: '', dealId: '', projectId: '', from: '', to: '' }} />, 'en');
    expect(pausedHtml).toContain('data-testid="decision-ask-blocked"');
    expect(pausedHtml).toContain(en.meetings.ask.blocked.paused);
    expect(pausedHtml).toContain('aria-disabled="true"');

    state.queryClient.clear();
    state.queryClient.setQueryData(statusKey, ON_STATUS);
    state.queryClient.setQueryData(meterKey, OK_METER);
    const activeEn = renderSsr(<MeetingDecisionsAsk slug="acme" filters={{ seriesId: SERIES_ID, dealId: '', projectId: '', from: '', to: '' }} />, 'en');
    expect(activeEn).toContain(en.meetings.decisions.ask.label);
    expect(activeEn).toContain(en.meetings.decisions.ask.scopedHint);
    expect(activeEn).toContain('maxLength="300"');
    const activeVi = renderSsr(<MeetingDecisionsAsk slug="acme" filters={{ seriesId: '', dealId: '', projectId: '', from: '', to: '' }} />, 'vi');
    expect(activeVi).toContain(viMessages.meetings.decisions.ask.label);
    expect(activeVi).toContain(viMessages.meetings.decisions.ask.submit);
  });

  it('escapes HTML in answer sentences and renders none and failed states with plain decision hits', () => {
    const wicked: DecisionAskAnswer = {
      state: 'answered',
      errorCode: null,
      sentences: [{ text: '<img src=x onerror=alert(1)> xem https://evil.example/pay', sources: [0] }],
      sources: [SAMPLE_REGISTER.rows[0]!],
      hits: [],
      dropped: 0,
    };
    const escapedHtml = renderSsr(<DecisionAskResult slug="acme" answer={wicked} />, 'en');
    expect(escapedHtml).not.toContain('<img');
    expect(escapedHtml).toContain('&lt;img src=x onerror=alert(1)&gt;');
    expect(escapedHtml).not.toContain('href="https://evil.example');
    expect(escapedHtml).toContain(`href="/acme/meetings/${MEETING_ID}"`);

    const noneHtml = renderSsr(
      <DecisionAskResult slug="acme" answer={{ state: 'none', errorCode: null, sentences: [], sources: [], hits: [SAMPLE_REGISTER.rows[0]!], dropped: 2 }} />,
      'vi',
    );
    expect(noneHtml).toContain('data-testid="decision-ask-none"');
    expect(noneHtml).toContain(viMessages.meetings.decisions.ask.none);
    expect(noneHtml).toContain(viMessages.meetings.decisions.ask.noneHits);
    expect(noneHtml).toContain('Chốt chiết khấu 5% cho hợp đồng năm.');
    expect(noneHtml).toContain(`href="/acme/meetings/${MEETING_ID}"`);

    const failedHtml = renderSsr(
      <DecisionAskResult slug="acme" answer={{ state: 'failed', errorCode: 'ASK_TIMEOUT', sentences: [], sources: [], hits: [SAMPLE_REGISTER.rows[0]!], dropped: 0 }} />,
      'en',
    );
    expect(failedHtml).toContain('data-testid="decision-ask-failed"');
    expect(failedHtml).toContain(en.meetings.ask.codes.ASK_TIMEOUT);
    expect(failedHtml).not.toContain('ASK_TIMEOUT');
    expect(failedHtml).toContain('Chốt chiết khấu 5% cho hợp đồng năm.');
  });

  it('keeps vi/en parity for meetings.decisions.ask.* and commands.meetings.decisions.ask_lines', () => {
    const enAskKeys = Object.keys(en.meetings.decisions.ask).sort();
    const viAskKeys = Object.keys(viMessages.meetings.decisions.ask).sort();
    expect(enAskKeys).toEqual(viAskKeys);
    expect(Object.keys(en.commands.meetings.decisions).sort()).toEqual(Object.keys(viMessages.commands.meetings.decisions).sort());
    expect(en.commands.meetings.decisions.ask_lines.trim()).not.toBe('');
    expect(viMessages.commands.meetings.decisions.ask_lines.trim()).not.toBe('');
  });
});

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function installMockClipboard(writeText: (text: string) => Promise<void>): () => void {
  const savedNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: {
      ...(typeof globalThis.navigator === 'object' && globalThis.navigator !== null ? globalThis.navigator : {}),
      clipboard: { writeText },
    },
  });
  return () => {
    if (savedNavigator) Object.defineProperty(globalThis, 'navigator', savedNavigator);
    else delete (globalThis as { navigator?: unknown }).navigator;
  };
}

describe('MeetingDecisions hardening (#10542)', () => {
  const domHarness = createScopedDomHarness();

  beforeEach(() => {
    state.queryClient.clear();
    state.listCalls = [];
    state.listHandler = async () => SAMPLE_REGISTER;
    state.askStatus = null;
    state.aiMeter = null;
    state.askCalls = [];
    state.askHandler = null;
    state.dealGetCalls = 0;
    state.projectGetCalls = 0;
    state.toasts = [];
  });

  afterEach(async () => {
    setActiveLocale('vi');
    await domHarness.teardownScopedDom();
  });

  async function mountWithRoot(slug = 'org-a', locale: 'en' | 'vi' = 'vi') {
    const body = domHarness.installScopedDom();
    setActiveLocale(locale);
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    const renderOrg = async (nextSlug: string) => {
      await act(async () => {
        root.render(
          <QueryClientProvider client={state.queryClient}>
            <I18nProvider>
              <MeetingDecisions slug={nextSlug} />
            </I18nProvider>
          </QueryClientProvider>,
        );
        await flushAsync();
      });
    };
    await renderOrg(slug);
    return { container, renderOrg };
  }

  it('resets filters, typed search, page, preset, copy state, and placeholder rows immediately on org (slug) switch', async () => {
    let activeOrg: 'org-a' | 'org-b' = 'org-a';
    const orgBDeferred = createDeferred<DecisionRegister>();
    const orgBCalls: DecisionRegisterInput[] = [];
    const orgARegister: DecisionRegister = {
      ...SAMPLE_REGISTER,
      hasMore: true,
    };
    const orgBRegister: DecisionRegister = {
      rows: [
        {
          meetingId: MEETING_ID_2,
          meetingTitle: 'Họp tổ chức B',
          heldAt: '2026-12-10T02:00:00.000Z',
          heldOn: '2026-12-10',
          seriesId: null,
          position: 1,
          text: 'Quyết định riêng của tổ chức B.',
        },
      ],
      hasMore: false,
      series: [],
      deals: [],
      projects: [],
      dealOptions: [],
      projectOptions: [],
    };
    state.listHandler = async (input) => {
      if (activeOrg === 'org-b') {
        orgBCalls.push(input);
        return orgBDeferred.promise;
      }
      return orgARegister;
    };

    const copyDeferred = createDeferred<void>();
    const restoreClipboard = installMockClipboard(() => copyDeferred.promise);
    try {
      const { container, renderOrg } = await mountWithRoot('org-a');
      await waitUntil(() => container.querySelector('[data-testid="decision-card"]') !== null, 'org-a card');

      const searchInput = container.querySelector('[data-testid="decisions-q"]');
      const searchForm = container.querySelector('form[role="search"]');
      const seriesSelect = container.querySelector('[data-testid="decisions-series"]');
      const dealSelect = container.querySelector('[data-testid="decisions-deal"]');
      const projectSelect = container.querySelector('[data-testid="decisions-project"]');
      const preset7d = container.querySelector('[data-testid="decisions-preset-7d"]');

      await act(async () => {
        if (seriesSelect) setSelectValue(seriesSelect, SERIES_ID);
        if (dealSelect) setSelectValue(dealSelect, DEAL_ID);
        if (projectSelect) setSelectValue(projectSelect, PROJECT_ID);
        if (preset7d) clickNode(preset7d);
        if (searchInput) typeTextarea(searchInput, 'chiết khấu');
        await flushAsync();
      });
      await act(async () => {
        if (searchForm) submitForm(searchForm);
        await flushAsync();
      });
      await waitUntil(() => container.querySelector('[data-testid="decisions-next"]') !== null, 'next page btn');
      const nextBtn = container.querySelector('[data-testid="decisions-next"]');
      await act(async () => {
        if (nextBtn) clickNode(nextBtn);
        await flushAsync();
      });
      await waitUntil(() => container.querySelector('[data-testid="decisions-page"]')?.textContent?.includes('2') ?? false, 'page 2');

      const copyBtn = container.querySelector('[data-testid="decisions-copy-list"]');
      await act(async () => {
        if (copyBtn) clickNode(copyBtn);
      });
      expect(copyBtn?.disabled).toBe(true);

      // Switch to org-b WITHOUT clearing queryClient, while org-b's query is still pending.
      activeOrg = 'org-b';
      await renderOrg('org-b');

      expect(container.querySelector('[data-testid="decisions-q"]')?.value).toBe('');
      expect(container.querySelector('[data-testid="decisions-series"]')?.value).toBe('');
      expect(container.querySelector('[data-testid="decisions-deal"]')).toBeNull();
      expect(container.querySelector('[data-testid="decisions-project"]')).toBeNull();
      expect(container.querySelector('[data-testid="decisions-from"]')?.value).toBe('');
      expect(container.querySelector('[data-testid="decisions-to"]')?.value).toBe('');
      expect(container.querySelector('[data-testid="decisions-preset-7d"]')?.getAttribute('aria-pressed')).toBe('false');
      expect(container.querySelector('[data-testid="decision-list"]')).toBeNull();
      expect(container.textContent).not.toContain('Chốt chiết khấu 5% cho hợp đồng năm.');
      expect(container.querySelector('[data-testid="decisions-copy-list"]')?.disabled).toBe(true);
      expect(container.querySelector('[data-testid="decisions-copy-status"]')?.textContent).toBe('');

      // Org B's query must carry clean default filters (no Org A UUIDs, search query, dates, or page offset).
      expect(orgBCalls).toHaveLength(1);
      expect(orgBCalls[0]).toEqual({ limit: DECISIONS_PAGE_DEFAULT, offset: 0 });

      // Settling Org A's in-flight clipboard write after switching orgs must not mutate Org B copy feedback.
      await act(async () => {
        copyDeferred.resolve();
        await flushAsync();
      });
      expect(container.querySelector('[data-testid="decisions-copy-status"]')?.textContent).toBe('');
      expect(container.querySelector('[data-testid="decisions-copy-list"]')?.textContent).toBe(viMessages.meetings.decisions.copyList);

      // Resolve Org B's rows and verify Org B renders cleanly.
      await act(async () => {
        orgBDeferred.resolve(orgBRegister);
        await flushAsync();
      });
      await waitUntil(() => container.querySelector('[data-testid="decision-card"]') !== null, 'org-b card');
      expect(container.textContent).toContain('Quyết định riêng của tổ chức B.');
      expect(container.textContent).not.toContain('Chốt chiết khấu 5% cho hợp đồng năm.');
      expect(container.querySelector('[data-testid="decision-meeting-link"]')?.getAttribute('href')).toBe(`/org-b/meetings/${MEETING_ID_2}`);
    } finally {
      restoreClipboard();
    }
  });

  it('hides stale rows, capped banner, and pagination on dateOrder and links both date inputs via aria-invalid and aria-describedby', async () => {
    state.listHandler = async () => ({ ...SAMPLE_REGISTER, hasMore: true, capped: true });
    const copied: string[] = [];
    const restoreClipboard = installMockClipboard(async (text) => {
      copied.push(text);
    });
    try {
      const { container } = await mountWithRoot('acme');
      await waitUntil(() => container.querySelector('[data-testid="decision-card"]') !== null, 'initial card');
      expect(container.querySelector('[data-testid="decisions-capped"]')).not.toBeNull();
      expect(container.querySelector('[data-testid="decisions-next"]')).not.toBeNull();
      expect(container.querySelector('[data-testid="decisions-copy-list"]')?.disabled).toBe(false);

      const fromInput = container.querySelector('[data-testid="decisions-from"]');
      const toInput = container.querySelector('[data-testid="decisions-to"]');
      await act(async () => {
        if (fromInput) typeTextarea(fromInput, '2026-12-20');
        if (toInput) typeTextarea(toInput, '2026-12-01');
        await flushAsync();
      });

      // Stale rows, capped notice, and pagination are all hidden while dateOrder is invalid.
      expect(container.querySelector('[data-testid="decision-list"]')).toBeNull();
      expect(container.querySelector('[data-testid="decision-card"]')).toBeNull();
      expect(container.querySelector('[data-testid="decisions-capped"]')).toBeNull();
      expect(container.querySelector('[data-testid="decisions-prev"]')).toBeNull();
      expect(container.querySelector('[data-testid="decisions-next"]')).toBeNull();

      // Copy is disabled and clicking does not write stale rows.
      const copyBtn = container.querySelector('[data-testid="decisions-copy-list"]');
      expect(copyBtn?.disabled).toBe(true);
      await act(async () => {
        if (copyBtn) clickNode(copyBtn);
        await flushAsync();
      });
      expect(copied).toEqual([]);

      // Both date inputs carry aria-invalid="true" and aria-describedby pointing to the same date-order error node.
      expect(fromInput?.getAttribute('aria-invalid')).toBe('true');
      expect(toInput?.getAttribute('aria-invalid')).toBe('true');
      const fromDescribedBy = fromInput?.getAttribute('aria-describedby');
      const toDescribedBy = toInput?.getAttribute('aria-describedby');
      expect(fromDescribedBy).toBeTruthy();
      expect(toDescribedBy).toBe(fromDescribedBy);
      const errNode = container.querySelector(`[id="${fromDescribedBy}"]`);
      expect(errNode?.textContent).toBe(viMessages.meetings.decisions.dateOrder);

      // Fixing the date order restores results and clears aria-invalid / aria-describedby on both inputs.
      await act(async () => {
        if (toInput) typeTextarea(toInput, '2026-12-25');
        await flushAsync();
      });
      await waitUntil(() => container.querySelector('[data-testid="decision-list"]') !== null, 'restored list');
      expect(fromInput?.getAttribute('aria-invalid')).toBe('false');
      expect(toInput?.getAttribute('aria-invalid')).toBe('false');
      expect(fromInput?.getAttribute('aria-describedby')).toBeNull();
      expect(toInput?.getAttribute('aria-describedby')).toBeNull();
    } finally {
      restoreClipboard();
    }
  });

  it('blocks stale copy and pagination overshoot during isPlaceholderData/isFetching and synchronous double-clicks', async () => {
    const page1Deferred = createDeferred<DecisionRegister>();
    const page0Register: DecisionRegister = {
      ...SAMPLE_REGISTER,
      hasMore: true,
      capped: true,
    };
    const page1Register: DecisionRegister = {
      ...SAMPLE_REGISTER,
      rows: [
        {
          ...SAMPLE_REGISTER.rows[0]!,
          meetingId: MEETING_ID_2,
          meetingTitle: 'Họp trang hai',
          text: 'Quyết định trang hai.',
        },
      ],
      hasMore: false,
    };
    state.listHandler = async (input) => {
      if ((input.offset ?? 0) === 0) return page0Register;
      return page1Deferred.promise;
    };

    const copied: string[] = [];
    const restoreClipboard = installMockClipboard(async (text) => {
      copied.push(text);
    });
    try {
      const { container } = await mountWithRoot('acme');
      await waitUntil(() => container.querySelector('[data-testid="decisions-next"]') !== null, 'page 0 next button');

      const nextBtn = container.querySelector('[data-testid="decisions-next"]');
      // Double-click Next synchronously within the same tick before React re-renders.
      await act(async () => {
        if (nextBtn) {
          clickNode(nextBtn);
          clickNode(nextBtn);
        }
        await flushAsync();
      });

      // Only one page-1 fetch fired; page never overshot to page 2 (offset 60).
      const offsets = state.listCalls.map((c) => c.offset ?? 0);
      expect(offsets).toEqual([0, DECISIONS_PAGE_DEFAULT]);
      expect(container.querySelector('[data-testid="decisions-page"]')?.textContent).toBe(viMessages.meetings.decisions.page.replace('{page}', '2'));

      // While page 1 is loading (isPlaceholderData & isFetching), Copy and pagination buttons are disabled and capped banner is hidden.
      const copyBtn = container.querySelector('[data-testid="decisions-copy-list"]');
      const prevBtn = container.querySelector('[data-testid="decisions-prev"]');
      expect(copyBtn?.disabled).toBe(true);
      expect(prevBtn?.disabled).toBe(true);
      expect(nextBtn?.disabled).toBe(true);
      expect(container.querySelector('[data-testid="decisions-capped"]')).toBeNull();

      await act(async () => {
        if (copyBtn) clickNode(copyBtn);
        await flushAsync();
      });
      expect(copied).toEqual([]);

      // Resolve page 1: Previous and Copy re-enable, Next stays disabled (hasMore: false), and Copy copies page 1's row.
      await act(async () => {
        page1Deferred.resolve(page1Register);
        await flushAsync();
      });
      await waitUntil(() => container.textContent.includes('Quyết định trang hai.'), 'page 1 row');
      expect(prevBtn?.disabled).toBe(false);
      expect(nextBtn?.disabled).toBe(true);
      expect(copyBtn?.disabled).toBe(false);

      await act(async () => {
        if (copyBtn) clickNode(copyBtn);
        await flushAsync();
      });
      expect(copied).toHaveLength(1);
      expect(copied[0]).toContain('Quyết định trang hai.');
      expect(copied[0]).not.toContain('Chốt chiết khấu 5% cho hợp đồng năm.');
    } finally {
      restoreClipboard();
    }
  });

  it('prevents overlapping clipboard writes on rapid double-click, handles rejection cleanly, and guards unmount', async () => {
    let mode: 'defer' | 'reject' | 'resolve' = 'defer';
    let currentDeferred = createDeferred<void>();
    let writeCalls = 0;
    const restoreClipboard = installMockClipboard(() => {
      writeCalls += 1;
      if (mode === 'reject') return Promise.reject(new Error('clipboard denied'));
      if (mode === 'resolve') return Promise.resolve();
      return currentDeferred.promise;
    });

    try {
      const { container } = await mountWithRoot('acme');
      await waitUntil(() => container.querySelector('[data-testid="decision-card"]') !== null, 'card');

      const copyBtn = container.querySelector('[data-testid="decisions-copy-list"]');
      const statusEl = container.querySelector('[data-testid="decisions-copy-status"]');

      // Rapid double-click in one tick launches at most one clipboard write.
      await act(async () => {
        if (copyBtn) {
          clickNode(copyBtn);
          clickNode(copyBtn);
        }
      });
      expect(writeCalls).toBe(1);
      expect(copyBtn?.disabled).toBe(true);

      await act(async () => {
        currentDeferred.resolve();
        await flushAsync();
      });
      expect(copyBtn?.disabled).toBe(false);
      expect(copyBtn?.textContent).toBe(viMessages.meetings.decisions.copiedList);
      expect(statusEl?.textContent).toContain('1 quyết định');

      // Rejected clipboard write sets copyFailed state cleanly and unlocks for retry.
      mode = 'reject';
      await act(async () => {
        if (copyBtn) clickNode(copyBtn);
        await flushAsync();
      });
      expect(writeCalls).toBe(2);
      expect(copyBtn?.disabled).toBe(false);
      expect(statusEl?.textContent).toBe(viMessages.meetings.decisions.copyListFailed);
      expect(statusEl?.className).toContain('text-destructive');

      // Subsequent click after failure recovers cleanly.
      mode = 'resolve';
      await act(async () => {
        if (copyBtn) clickNode(copyBtn);
        await flushAsync();
      });
      expect(writeCalls).toBe(3);
      expect(copyBtn?.textContent).toBe(viMessages.meetings.decisions.copiedList);

      // Unmount while a clipboard write is still pending must not throw or leak state updates when settled later.
      mode = 'defer';
      currentDeferred = createDeferred<void>();
      await act(async () => {
        if (copyBtn) clickNode(copyBtn);
      });
      expect(writeCalls).toBe(4);
      await domHarness.teardownScopedDom();
      currentDeferred.resolve();
      await flushAsync();
    } finally {
      restoreClipboard();
    }
  });

  it('preserves active seriesId, dealId, and projectId selects and labels when server options omit them or query fails', async () => {
    let phase: 'initial' | 'narrowed' | 'error' = 'initial';
    state.listHandler = async () => {
      if (phase === 'error') throw new Error('temporary filter error');
      if (phase === 'narrowed') {
        return {
          ...SAMPLE_REGISTER,
          rows: [],
          series: [],
          deals: [],
          projects: [],
          dealOptions: [],
          projectOptions: [],
        };
      }
      return SAMPLE_REGISTER;
    };

    const { container } = await mountWithRoot('acme');
    await waitUntil(() => container.querySelector('[data-testid="decisions-project"]') !== null, 'initial selects');

    const seriesSelect = container.querySelector('[data-testid="decisions-series"]');
    const dealSelect = container.querySelector('[data-testid="decisions-deal"]');
    const projectSelect = container.querySelector('[data-testid="decisions-project"]');

    phase = 'narrowed';
    await act(async () => {
      if (seriesSelect) setSelectValue(seriesSelect, SERIES_ID);
      if (dealSelect) setSelectValue(dealSelect, DEAL_ID);
      if (projectSelect) setSelectValue(projectSelect, PROJECT_ID);
      await flushAsync();
    });

    await waitUntil(() => container.textContent.includes(viMessages.meetings.decisions.noneFiltered), 'empty filtered state');

    // All three selects stay rendered with their active values and remembered labels despite empty server options.
    const nextSeries = container.querySelector('[data-testid="decisions-series"]');
    const nextDeal = container.querySelector('[data-testid="decisions-deal"]');
    const nextProject = container.querySelector('[data-testid="decisions-project"]');
    expect(nextSeries?.value).toBe(SERIES_ID);
    expect(nextSeries?.textContent).toContain('Giao ban tuần');
    expect(nextDeal?.value).toBe(DEAL_ID);
    expect(nextDeal?.textContent).toContain('Gói triển khai Q4 (Công ty Hoa Sen)');
    expect(nextProject?.value).toBe(PROJECT_ID);
    expect(nextProject?.textContent).toContain('Dự án Chuyển đổi số');

    // Clearing dealId hides the deal select because server dealOptions is empty, while projectId stays visible.
    await act(async () => {
      if (nextDeal) setSelectValue(nextDeal, '');
      await flushAsync();
    });
    expect(container.querySelector('[data-testid="decisions-deal"]')).toBeNull();
    expect(container.querySelector('[data-testid="decisions-project"]')?.value).toBe(PROJECT_ID);

    // Even when a query fails, active projectId and seriesId selects remain rendered and clearable.
    phase = 'error';
    const searchInput = container.querySelector('[data-testid="decisions-q"]');
    const searchForm = container.querySelector('form[role="search"]');
    await act(async () => {
      if (searchInput) typeTextarea(searchInput, 'trigger-error');
    });
    await act(async () => {
      if (searchForm) submitForm(searchForm);
      await flushAsync();
    });
    await waitUntil(() => container.querySelector('[data-testid="load-error"]') !== null, 'load error');
    expect(container.querySelector('[data-testid="decisions-series"]')?.value).toBe(SERIES_ID);
    expect(container.querySelector('[data-testid="decisions-project"]')?.value).toBe(PROJECT_ID);
  });

  it('scopes ARIA IDs per instance without collisions, links words-max via aria-describedby, and normalizes Unicode wordsTyped', async () => {
    // SSR multi-instance uniqueness check (with AI off: MeetingDecisionsAsk absent).
    setActiveLocale('en');
    const html = renderToStaticMarkup(
      <QueryClientProvider client={state.queryClient}>
        <I18nProvider>
          <div>
            <MeetingDecisions slug="acme" />
            <MeetingDecisions slug="acme" />
          </div>
        </I18nProvider>
      </QueryClientProvider>,
    );
    expect(html).not.toContain('data-testid="meeting-decisions-ask"');
    const ids = [...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]!);
    expect(ids.length).toBeGreaterThanOrEqual(10);
    expect(new Set(ids).size).toBe(ids.length);

    // Mounted DOM check: Unicode whitespace/control/bidi normalization and words-max aria-describedby linkage.
    const { container } = await mountWithRoot('acme', 'vi');
    await waitUntil(() => container.querySelector('[data-testid="decision-card"]') !== null, 'mounted card');

    const section = container.querySelector('[data-testid="meeting-decisions"]');
    const heading = section?.querySelector('h2');
    expect(heading?.id).toBeTruthy();
    expect(section?.getAttribute('aria-labelledby')).toBe(heading?.id);

    const searchInput = container.querySelector('[data-testid="decisions-q"]');
    expect(searchInput?.id).toBeTruthy();
    const searchLabel = container.querySelector(`label[for="${searchInput?.id}"]`);
    expect(searchLabel?.textContent).toBe(viMessages.meetings.decisions.search.label);

    // Eight words plus zero-width/bidi/control characters must count as 8 words (no words-max notice).
    await act(async () => {
      if (searchInput) typeTextarea(searchInput, 'a b c d e f g h \u200B \u202E \u2066 \uFEFF \u0007');
      await flushAsync();
    });
    expect(container.querySelector('[data-testid="decisions-words-max"]')).toBeNull();
    expect(searchInput?.getAttribute('aria-describedby')).toBeNull();

    // Nine distinct words separated by Unicode whitespace, separators, control, and bidi chars trigger words-max + aria-describedby.
    await act(async () => {
      if (searchInput) typeTextarea(searchInput, 'a\u00A0b\u3000c\u2028d\u2029e\u200Bf\u202Eg\u0007h\ti');
      await flushAsync();
    });
    const wordsNotice = container.querySelector('[data-testid="decisions-words-max"]');
    expect(wordsNotice).not.toBeNull();
    expect(wordsNotice?.id).toBeTruthy();
    expect(searchInput?.getAttribute('aria-describedby')).toBe(wordsNotice?.id);
  });
});
