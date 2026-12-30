// SPDX-License-Identifier: AGPL-3.0-only
// Mounted DOM tests for QuoteCreateDialog (#13863):
// - Existing open deal flow (calls crm.quotes.save only, inherits deal currency, refreshes quotes, closes & hands off)
// - New paired deal flow (auto-selected when customer has no open deals, explicit confirmation checkbox gate, calls crm.deals.create then crm.quotes.save)
// - Partial failure safety (crm.deals.create succeeds, crm.quotes.save fails -> switches to existing mode with created deal so retry never duplicates)
// - Currency override mismatch disclosure and mobile touch-target hygiene
import { QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Deal, PartyChoice, Quote } from '@ludy/kernel-contract';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const PARTY_WITH_DEAL: PartyChoice = {
  id: '00000000-0000-4000-8000-000000000101',
  name: 'Northwind Studio',
  kind: 'organization',
  taxCode: null,
};
const PARTY_NO_DEAL: PartyChoice = {
  id: '00000000-0000-4000-8000-000000000102',
  name: 'Solstice Cafe',
  kind: 'organization',
  taxCode: null,
};
const OPEN_DEAL: Deal = {
  id: '00000000-0000-4000-8000-000000000201',
  partyId: PARTY_WITH_DEAL.id,
  partyName: PARTY_WITH_DEAL.name,
  title: 'Annual Website Retainer',
  amount: '12000.00',
  currency: 'USD',
  stageId: '00000000-0000-4000-8000-000000000301',
  stageKind: 'open',
  expectedClose: null,
  ownerUserId: null,
  lostReason: null,
  closedAt: null,
  version: 1,
  canDelete: true,
  followUp: null,
  partyDuplicateOf: null,
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
  actorOrigin: 'ui',
  tainted: false,
  referredByPartyId: null,
  referredByPartyName: null,
  referredByOrigin: 'ui',
  referralWonAt: null,
};
const CREATED_DEAL: Deal = {
  ...OPEN_DEAL,
  id: '00000000-0000-4000-8000-000000000299',
  partyId: PARTY_NO_DEAL.id,
  partyName: PARTY_NO_DEAL.name,
  title: 'Quote for Solstice Cafe',
  amount: '0',
  currency: 'EUR',
};

function makeDraftQuote(dealId: string, partyId: string, currency: string): Quote {
  return {
    id: '00000000-0000-4000-8000-000000000401',
    dealId,
    dealTitle: 'Draft deal',
    partyId,
    partyName: 'Customer',
    number: null,
    revision: 1,
    revisesId: null,
    status: 'draft',
    expired: false,
    validUntil: '2027-01-15',
    currency,
    subtotal: '0',
    vatAmount: '0',
    total: '0',
    lineCount: 0,
    sentAt: null,
    sentVia: null,
    firstViewedAt: null,
    version: 1,
    createdBy: '00000000-0000-4000-8000-000000000001',
    createdAt: '2026-12-29T00:00:00.000Z',
    updatedAt: '2026-12-29T00:00:00.000Z',
    actorOrigin: 'ui',
    tainted: false,
    notes: null,
    terms: null,
    buyer: null,
    lines: [],
    links: [],
    milestones: [],
    milestoneSummary: null,
    discountApproval: null,
  };
}

const state = vi.hoisted(() => ({
  queryClient: null as unknown as import('@tanstack/react-query').QueryClient,
  dealsByParty: {} as Record<string, Deal[]>,
  dealsLoadFailuresRemaining: 0,
  dealCreateCalls: [] as Array<Record<string, unknown>>,
  quoteSaveCalls: [] as Array<Record<string, unknown>>,
  quoteSaveFailuresRemaining: 0,
  quoteSaveDeferred: null as {
    promise: Promise<Quote>;
    resolve: (quote: Quote) => void;
    reject: (err: unknown) => void;
  } | null,
  quoteSaveErrorToThrow: null as unknown,
  refreshDealsCalls: 0,
  refreshQuotesCalls: 0,
}));

vi.mock('@tanstack/react-router', async () => {
  const { createElement: h } = await import('react');
  return {
    Link: ({
      children,
      to,
      params,
      search,
      ...rest
    }: {
      children?: ReactNode;
      to?: string;
      params?: Record<string, string>;
      search?: Record<string, unknown>;
    } & Record<string, unknown>) => {
      let href = to ?? '#';
      if (params) {
        for (const [k, v] of Object.entries(params)) {
          href = href.replace(`$${k}`, encodeURIComponent(v));
        }
      }
      if (search) {
        const qs = new URLSearchParams(
          Object.entries(search)
            .filter(([, v]) => v !== undefined && v !== null)
            .map(([k, v]) => [k, String(v)]),
        ).toString();
        if (qs) href = `${href}?${qs}`;
      }
      return h('a', { href, ...rest }, children);
    },
  };
});

vi.mock('@ludy/ui/components/dialog', () => ({
  Dialog: ({ open, children }: { open: boolean; children?: ReactNode }) => (open ? <div>{children}</div> : null),
  DialogContent: ({ children, ...rest }: { children?: ReactNode; closeLabel?: string } & Record<string, unknown>) => {
    const props = { ...rest };
    delete props.closeLabel;
    return <div {...props}>{children}</div>;
  },
  DialogHeader: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  DialogTitle: ({ children }: { children?: ReactNode }) => <h2>{children}</h2>,
  DialogDescription: ({ children }: { children?: ReactNode }) => <p>{children}</p>,
  DialogFooter: ({ children, ...rest }: { children?: ReactNode } & Record<string, unknown>) => (
    <div {...rest}>{children}</div>
  ),
}));

vi.mock('@ludy/ui/components/checkbox', () => ({
  Checkbox: ({
    checked,
    disabled,
    onCheckedChange,
    ...rest
  }: {
    checked?: boolean;
    disabled?: boolean;
    onCheckedChange?: (checked: boolean) => void;
  } & Record<string, unknown>) => (
    <button
      type="button"
      role="checkbox"
      aria-checked={Boolean(checked)}
      disabled={disabled}
      onClick={() => onCheckedChange?.(!checked)}
      {...rest}
    />
  ),
}));

vi.mock('../src/components/deal-form.tsx', () => ({
  refreshDeals: () => {
    state.refreshDealsCalls += 1;
  },
  PartyPicker: ({
    value,
    locked,
    onPick,
  }: {
    value: PartyChoice | null;
    locked: boolean;
    onPick: (party: PartyChoice | null) => void;
  }) => (
    <div data-testid="stub-party-picker" data-locked={String(locked)}>
      <span data-testid="stub-party-value">{value?.name ?? 'none'}</span>
      {!locked && (
        <>
          <button type="button" data-testid="pick-party-with-deal" onClick={() => onPick(PARTY_WITH_DEAL)}>
            pick-with-deal
          </button>
          <button type="button" data-testid="pick-party-no-deal" onClick={() => onPick(PARTY_NO_DEAL)}>
            pick-no-deal
          </button>
        </>
      )}
    </div>
  ),
}));

vi.mock('../src/components/quote-send.tsx', () => ({
  refreshQuoteQueries: () => {
    state.refreshQuotesCalls += 1;
  },
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.queryClient = new QC({
    defaultOptions: { queries: { retry: false, retryOnMount: false }, mutations: { retry: false } },
  });
  const makeNode = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      apply: (_t, _thisArg, args: [Record<string, unknown>]) => {
        const route = path.join('.');
        const input = args[0] ?? {};
        if (route === 'crm.deals.create') {
          state.dealCreateCalls.push(input);
          return Promise.resolve({
            ...CREATED_DEAL,
            partyId: String(input.partyId),
            title: String(input.title),
            currency: String(input.currency ?? 'EUR'),
          });
        }
        if (route === 'crm.quotes.save') {
          state.quoteSaveCalls.push(input);
          if (state.quoteSaveDeferred) {
            const { promise } = state.quoteSaveDeferred;
            state.quoteSaveDeferred = null;
            return promise;
          }
          if (state.quoteSaveFailuresRemaining > 0) {
            state.quoteSaveFailuresRemaining -= 1;
            const err = state.quoteSaveErrorToThrow ?? Object.assign(new Error('QUOTE_SAVE_FAILED'), { code: 'MFA_REQUIRED', status: 403 });
            state.quoteSaveErrorToThrow = null;
            return Promise.reject(err);
          }
          return Promise.resolve(
            makeDraftQuote(String(input.dealId), PARTY_NO_DEAL.id, String(input.currency ?? 'USD')),
          );
        }
        return Promise.resolve({});
      },
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (args?: { input?: Record<string, unknown> }) => {
            const route = path.join('.');
            const input = args?.input ?? {};
            return {
              queryKey: [...path, input],
              queryFn: async () => {
                if (route === 'crm.deals.byParty') {
                  if (state.dealsLoadFailuresRemaining > 0) {
                    state.dealsLoadFailuresRemaining -= 1;
                    throw new Error('DEALS_UNAVAILABLE');
                  }
                  const partyId = String(input.partyId ?? '');
                  return state.dealsByParty[partyId] ?? [];
                }
                return [];
              },
            };
          };
        }
        if (prop === 'key' || prop === 'queryKey') return () => path;
        return makeNode([...path, prop]);
      },
    });
  return {
    orpc: makeNode([]),
    client: makeNode([]),
    queryClient: state.queryClient,
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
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
const { QuoteCreateDialog } = await import('../src/components/quote-create-dialog.tsx');

const valueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;
function setValue(node: FakeDomNode, next: string): void {
  valueSetter.call(node, next);
  node.dispatchEvent({ type: node.tagName === 'SELECT' ? 'change' : 'input', bubbles: true, cancelable: true });
}

function clickNode(node: FakeDomNode): void {
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

function submitForm(form: FakeDomNode): void {
  form.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
}

function mount(harness: ReturnType<typeof createScopedDomHarness>) {
  const body = harness.installScopedDom();
  (globalThis.document as unknown as Record<string, unknown>).oninput = null;
  (globalThis.document as unknown as Record<string, unknown>).onchange = null;
  const container = new FakeDomNode(1, 'div');
  body.appendChild(container);
  const root = createRoot(container as unknown as Element);
  harness.setMountedRoot(root);
  return { container, root };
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

describe('QuoteCreateDialog (#13863)', () => {
  const domHarness = createScopedDomHarness();

  beforeEach(() => {
    setActiveLocale('en');
    state.queryClient.clear();
    state.dealsByParty = {
      [PARTY_WITH_DEAL.id]: [OPEN_DEAL],
      [PARTY_NO_DEAL.id]: [],
    };
    state.dealsLoadFailuresRemaining = 0;
    state.dealCreateCalls = [];
    state.quoteSaveCalls = [];
    state.quoteSaveFailuresRemaining = 0;
    state.quoteSaveDeferred = null;
    state.quoteSaveErrorToThrow = null;
    state.refreshDealsCalls = 0;
    state.refreshQuotesCalls = 0;
  });

  afterEach(async () => {
    setActiveLocale('vi');
    await domHarness.teardownScopedDom();
  });

  it('links an existing open deal without creating a duplicate deal and inherits deal currency', async () => {
    const onOpenChange = vi.fn();
    const onCreated = vi.fn();
    const { container, root } = mount(domHarness);

    await act(async () => {
      root.render(
        <QueryClientProvider client={state.queryClient}>
          <I18nProvider>
            <QuoteCreateDialog
              open
              onOpenChange={onOpenChange}
              slug="acme"
              orgBaseCurrency="EUR"
              onCreated={onCreated}
            />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });

    await act(async () => {
      clickNode(container.querySelector('[data-testid="pick-party-with-deal"]')!);
    });
    await waitUntil(
      () => container.querySelector('[data-testid="quote-create-deal-select"]') !== null,
      'existing deal select visible',
    );

    expect(container.querySelectorAll('[title]')).toHaveLength(0);
    expect(container.textContent).not.toMatch(/[—–]/);
    expect(container.querySelector('[data-testid="quote-create-submit"]')!.className).toContain('max-md:min-h-11');
    expect((container.querySelector('[data-testid="quote-create-currency"]') as FakeDomNode).value).toBe('USD');

    // Override currency and verify mismatch hint appears.
    await act(async () => {
      setValue(container.querySelector('[data-testid="quote-create-currency"]')!, 'EUR');
    });
    expect(container.textContent).toContain('Selected deal currency is USD');

    await act(async () => {
      setValue(container.querySelector('[data-testid="quote-create-notes"]')!, 'Net 15 terms');
      submitForm(container.querySelector('[data-testid="quote-create-form"]')!);
    });

    await waitUntil(() => onCreated.mock.calls.length === 1, 'onCreated called');
    expect(state.dealCreateCalls).toHaveLength(0);
    expect(state.quoteSaveCalls).toEqual([
      {
        dealId: OPEN_DEAL.id,
        currency: 'EUR',
        notes: 'Net 15 terms',
        lines: [],
      },
    ]);
    expect(state.refreshQuotesCalls).toBe(1);
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it('requires explicit confirmation before creating a paired deal and avoids duplicating it on partial-failure retry', async () => {
    const onOpenChange = vi.fn();
    const onCreated = vi.fn();
    state.quoteSaveFailuresRemaining = 1;
    // Capture the error delivered to MutationCache to confirm code/status are preserved on partial failure.
    const mutationErrors: unknown[] = [];
    const origOnError = state.queryClient.getMutationCache().config.onError;
    state.queryClient.getMutationCache().config.onError = (err) => {
      mutationErrors.push(err);
    };
    const { container, root } = mount(domHarness);

    try {
      await act(async () => {
        root.render(
          <QueryClientProvider client={state.queryClient}>
            <I18nProvider>
              <QuoteCreateDialog
                open
                onOpenChange={onOpenChange}
                slug="acme"
                orgBaseCurrency="EUR"
                onCreated={onCreated}
              />
            </I18nProvider>
          </QueryClientProvider>,
        );
      });

      await act(async () => {
        clickNode(container.querySelector('[data-testid="pick-party-no-deal"]')!);
      });
      await waitUntil(
        () => container.querySelector('[data-testid="quote-create-new-deal-fields"]') !== null,
        'new deal fields auto-shown when customer has no open deals',
      );

      // Submitting without checking the explicit confirmation box must NOT create a deal.
      await act(async () => {
        submitForm(container.querySelector('[data-testid="quote-create-form"]')!);
      });
      expect(state.dealCreateCalls).toHaveLength(0);
      expect(state.quoteSaveCalls).toHaveLength(0);
      expect(container.querySelector('#quote-create-confirm-deal-error')).not.toBeNull();

      // Check confirmation box and submit: deal succeeds, first quote save fails.
      await act(async () => {
        clickNode(container.querySelector('[data-testid="quote-create-confirm-new-deal"]')!);
      });
      await act(async () => {
        submitForm(container.querySelector('[data-testid="quote-create-form"]')!);
      });
      await waitUntil(
        () => container.querySelector('[data-testid="quote-create-partial-deal-notice"]') !== null,
        'partial deal created notice shown',
      );
      expect(state.dealCreateCalls).toEqual([
        {
          partyId: PARTY_NO_DEAL.id,
          title: 'Quote for Solstice Cafe',
          amount: '0',
          currency: 'EUR',
          expectedClose: null,
        },
      ]);
      expect(state.quoteSaveCalls).toHaveLength(1);
      expect(state.refreshDealsCalls).toBe(1);
      expect(mutationErrors).toHaveLength(1);
      expect((mutationErrors[0] as { code?: string; status?: number }).code).toBe('MFA_REQUIRED');
      expect((mutationErrors[0] as { code?: string; status?: number }).status).toBe(403);
      const partialNotice = container.querySelector('[data-testid="quote-create-partial-deal-notice"]');
      expect(partialNotice?.querySelector('a')?.getAttribute('href')).toBe(`/acme/deals/${CREATED_DEAL.id}?tab=quotes`);
      expect((container.querySelector('[data-testid="quote-create-mode-new"]') as FakeDomNode).disabled).toBe(true);
      expect(container.querySelector('[data-testid="quote-create-submit"]')!.textContent).toBe('Retry draft quote');

      // Retrying attaches the draft quote to the already-created deal without calling crm.deals.create again.
      await act(async () => {
        submitForm(container.querySelector('[data-testid="quote-create-form"]')!);
      });
      await waitUntil(() => onCreated.mock.calls.length === 1, 'onCreated after retry');
      expect(state.dealCreateCalls).toHaveLength(1);
      expect(state.quoteSaveCalls).toHaveLength(2);
      expect(state.quoteSaveCalls[1]).toEqual({
        dealId: CREATED_DEAL.id,
        currency: 'EUR',
        lines: [],
      });
      expect(state.refreshQuotesCalls).toBe(1);
      expect(onOpenChange).toHaveBeenCalledWith(false);
    } finally {
      const mutationConfig = state.queryClient.getMutationCache().config;
      if (origOnError !== undefined) {
        mutationConfig.onError = origOnError;
      } else {
        delete mutationConfig.onError;
      }
    }
  });

  it('blocks new-deal submit when customer deals fail to load until retry succeeds', async () => {
    state.dealsLoadFailuresRemaining = 1;
    const { container, root } = mount(domHarness);

    await act(async () => {
      root.render(
        <QueryClientProvider client={state.queryClient}>
          <I18nProvider>
            <QuoteCreateDialog
              open
              onOpenChange={vi.fn()}
              slug="acme"
              orgBaseCurrency="EUR"
              onCreated={vi.fn()}
            />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });

    await act(async () => {
      clickNode(container.querySelector('[data-testid="pick-party-with-deal"]')!);
    });
    await waitUntil(
      () => (container.textContent ?? '').includes('Could not load deals for this customer.'),
      'deals load error shown',
    );
    expect((container.querySelector('[data-testid="quote-create-submit"]') as FakeDomNode).disabled).toBe(true);

    await act(async () => {
      submitForm(container.querySelector('[data-testid="quote-create-form"]')!);
    });
    expect(state.dealCreateCalls).toHaveLength(0);
    expect(state.quoteSaveCalls).toHaveLength(0);

    // Clicking Retry loads the existing deal and re-enables submit.
    const retryBtn = container.querySelectorAll('button').find((btn) => btn.textContent === 'Retry');
    expect(retryBtn).toBeDefined();
    await act(async () => {
      clickNode(retryBtn!);
    });
    await waitUntil(
      () => container.querySelector('[data-testid="quote-create-deal-select"]') !== null,
      'existing deal select loaded after retry',
    );
    expect((container.querySelector('[data-testid="quote-create-submit"]') as FakeDomNode).disabled).toBe(false);
  });

  it('locks PartyPicker while quote creation is pending so the customer cannot change mid-request', async () => {
    let resolveSave!: (quote: Quote) => void;
    const promise = new Promise<Quote>((resolve) => {
      resolveSave = resolve;
    });
    state.quoteSaveDeferred = { promise, resolve: resolveSave, reject: () => undefined };
    const onCreated = vi.fn();
    const { container, root } = mount(domHarness);

    await act(async () => {
      root.render(
        <QueryClientProvider client={state.queryClient}>
          <I18nProvider>
            <QuoteCreateDialog
              open
              onOpenChange={vi.fn()}
              slug="acme"
              orgBaseCurrency="EUR"
              onCreated={onCreated}
            />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });

    await act(async () => {
      clickNode(container.querySelector('[data-testid="pick-party-with-deal"]')!);
    });
    await waitUntil(
      () => container.querySelector('[data-testid="quote-create-deal-select"]') !== null,
      'existing deal select visible',
    );
    expect(container.querySelector('[data-testid="stub-party-picker"]')!.getAttribute('data-locked')).toBe('false');

    await act(async () => {
      submitForm(container.querySelector('[data-testid="quote-create-form"]')!);
    });
    await waitUntil(
      () => container.querySelector('[data-testid="stub-party-picker"]')!.getAttribute('data-locked') === 'true',
      'party picker locked while request is in flight',
    );
    expect(container.querySelector('[data-testid="pick-party-no-deal"]')).toBeNull();

    await act(async () => {
      resolveSave(makeDraftQuote(OPEN_DEAL.id, PARTY_WITH_DEAL.id, 'USD'));
    });
    await waitUntil(() => onCreated.mock.calls.length === 1, 'onCreated after deferred save resolves');
  });

  it('refreshes caches without navigating when unmounted while save is pending', async () => {
    let resolveSave!: (quote: Quote) => void;
    const promise = new Promise<Quote>((resolve) => {
      resolveSave = resolve;
    });
    state.quoteSaveDeferred = { promise, resolve: resolveSave, reject: () => undefined };
    const onOpenChange = vi.fn();
    const onCreated = vi.fn();
    const { container, root } = mount(domHarness);

    await act(async () => {
      root.render(
        <QueryClientProvider client={state.queryClient}>
          <I18nProvider>
            <QuoteCreateDialog
              open
              onOpenChange={onOpenChange}
              slug="acme"
              orgBaseCurrency="EUR"
              onCreated={onCreated}
            />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });

    await act(async () => {
      clickNode(container.querySelector('[data-testid="pick-party-with-deal"]')!);
    });
    await waitUntil(
      () => container.querySelector('[data-testid="quote-create-deal-select"]') !== null,
      'existing deal select visible',
    );
    await act(async () => {
      submitForm(container.querySelector('[data-testid="quote-create-form"]')!);
    });
    await waitUntil(() => state.quoteSaveCalls.length === 1, 'save started');

    // Simulate browser Back unmounting the dialog before the request completes.
    await act(async () => {
      root.render(null);
    });
    await act(async () => {
      resolveSave(makeDraftQuote(OPEN_DEAL.id, PARTY_WITH_DEAL.id, 'USD'));
    });
    await waitUntil(() => state.refreshQuotesCalls === 1, 'cache refreshed after unmount');
    expect(onCreated).not.toHaveBeenCalled();
    expect(onOpenChange).not.toHaveBeenCalled();
  });
});
