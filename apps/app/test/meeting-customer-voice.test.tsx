// SPDX-License-Identifier: AGPL-3.0-only
// "What customers said this month" on the meetings page (#9050, #10334): one button that stays when AI is off, with a concise polite status region (never wrapping interactive controls or nested live regions) and a phone-size target;
// the panel shows Vy's themes, each with the meetings its citations name and their count (code's work), or the code-only list of tracked words per customer meeting, and says whether the list is Vy's or the code's and why.
// Covers server-rendered markup, i18n parity, and mounted DOM hardening (double-click lock, org/epoch fencing, status invalidation, copy reset on filter/term changes, stable keys, and non-nested ARIA live regions).
import { QueryClientProvider } from '@tanstack/react-query';
import { StrictMode, act, type ReactNode } from 'react';
import type { Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CUSTOMER_VOICE_THEMES_MAX, CUSTOMER_VOICE_WHY, type CustomerVoiceAnswer, type CustomerVoiceStatus } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const rpcState = vi.hoisted(() => ({
  client: null as unknown as import('@tanstack/react-query').QueryClient,
  gatherCall: vi.fn<() => Promise<CustomerVoiceAnswer>>(),
  statusCall: vi.fn<() => Promise<CustomerVoiceStatus>>(),
  copyCall: vi.fn<(text: string) => Promise<boolean>>(),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  rpcState.client = new QC({
    defaultOptions: { queries: { retry: false, retryOnMount: false }, mutations: { retry: false } },
  });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return () => ({
            queryKey: path,
            queryFn: () => {
              const route = path.join('.');
              if (route === 'meetings.customerVoice.status' && rpcState.statusCall.getMockImplementation()) {
                return rpcState.statusCall();
              }
              return Promise.reject(new Error('not fetched'));
            },
          });
        }
        if (prop === 'key') return () => path;
        if (prop === 'call') {
          const route = path.join('.');
          if (route === 'meetings.customerVoice.gather') return rpcState.gatherCall;
          return () => Promise.reject(new Error(`unexpected rpc call: ${route}`));
        }
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    queryClient: rpcState.client,
    errorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
  };
});

vi.mock('../src/lib/meeting-insights-workbench.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/meeting-insights-workbench.ts')>();
  return {
    ...actual,
    copyInsightsText: (text: string) => rpcState.copyCall(text),
  };
});

vi.mock('../src/i18n/provider.tsx', () => ({ useFormat: () => ({ date: (v: string) => `date:${v.slice(0, 10)}`, aiAmount: (v: string) => `$${v}`, number: (v: number | bigint | string) => String(v), money: (v: string) => `vnd:${v}` }) }));
vi.mock('@tanstack/react-router', async (importOriginal) => {
  const { createElement } = await import('react');
  return {
    ...(await importOriginal<object>()),
    Link: ({ children, to, params, ...rest }: { children?: ReactNode; to: string; params?: Record<string, string> } & Record<string, unknown>) =>
      createElement('a', { href: to.replace('$slug', params?.slug ?? '').replace('$id', params?.id ?? ''), ...rest }, children),
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { MeetingCustomerVoice, CustomerVoiceResult } = await import('../src/components/meeting-customer-voice.tsx');

const statusKeyOf = (slug: string) => ['meetings', 'customerVoice', 'status', slug] as const;

function clickNode(node: FakeDomNode | null | undefined): void {
  if (!node) throw new Error('Expected DOM node to click');
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

function setFieldValue(node: FakeDomNode, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')?.set;
  if (node.tagName === 'INPUT' && node.type === '') node.type = 'search';
  setter?.call(node, value);
  node.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 8; i += 1) {
    await Promise.resolve();
  }
}

function createDeferred<T>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (err: unknown) => void } {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const ref = (n: number) => ({ meetingId: id(n), title: `Họp khách ${n}`, heldAt: '2026-12-01T02:00:00.000Z' });
const answer = (over: Partial<CustomerVoiceAnswer> = {}): CustomerVoiceAnswer => ({
  by: 'vy',
  why: null,
  themes: [
    { text: 'Khách chê giá cao.', meetings: [ref(1), ref(2)], count: 2 },
    { text: 'Khách lo giao hàng chậm.', meetings: [ref(3)], count: 1 },
  ],
  terms: [],
  meetings: 3,
  facts: 9,
  offered: 9,
  cut: false,
  dropped: 0,
  ...over,
});

function render(node: ReactNode, locale: 'en' | 'vi' = 'en') {
  rpcState.client.clear();
  return renderToStaticMarkup(
    <QueryClientProvider client={rpcState.client}>
      <IntlProvider locale={locale} messages={catalog(locale)}>
        {node}
      </IntlProvider>
    </QueryClientProvider>,
  );
}
const text = (html: string) => html.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ');

describe('MeetingCustomerVoice', () => {
  it('has one labelled button, at least 44 px on a phone, that controls the results region containing a dedicated polite status element from the start', () => {
    const html = render(<MeetingCustomerVoice slug="acme" />);
    expect(html.match(/data-testid="customer-voice-run"/g)).toHaveLength(1);
    expect(html).toMatch(/<button[^>]*type="button"/);
    expect(html).toContain('max-md:min-h-11');
    const controls = /data-testid="customer-voice-run"[^>]*aria-controls="([^"]+)"|aria-controls="([^"]+)"[^>]*data-testid="customer-voice-run"/.exec(html);
    const panelId = controls?.[1] ?? controls?.[2];
    expect(panelId).toBeTruthy();
    // The controlled outer region carries the id without aria-live, while the dedicated status element inside carries role="status" aria-live="polite".
    const region = (html.match(/<div[^>]*>/g) ?? []).find((tag) => tag.includes(`id="${panelId as string}"`));
    expect(region).toBeTruthy();
    expect(region).not.toContain('aria-live=');
    const liveStatus = (html.match(/<div[^>]*>/g) ?? []).find((tag) => tag.includes('data-testid="customer-voice-live"'));
    expect(liveStatus).toContain('role="status"');
    expect(liveStatus).toContain('aria-live="polite"');
    // Nothing is shown before the click.
    expect(html).not.toContain('data-testid="customer-voice-panel"');
    expect(text(html)).toContain(catalog('en').meetings.customerVoice.submit);
    expect(text(html)).toContain(catalog('en').meetings.customerVoice.title);
    expect(text(render(<MeetingCustomerVoice slug="acme" />, 'vi'))).toContain(catalog('vi').meetings.customerVoice.submit);
  });

  it('says what one run costs when Vy may be asked, in tokens when there is no price, and nothing when it may not', () => {
    const withStatus = (status: unknown, slug = 'acme') => {
      rpcState.client.clear();
      rpcState.client.setQueryData(statusKeyOf(slug), status);
      return renderToStaticMarkup(
        <QueryClientProvider client={rpcState.client}>
          <IntlProvider locale="en" messages={catalog('en')}>
            <MeetingCustomerVoice slug={slug} />
          </IntlProvider>
        </QueryClientProvider>,
      );
    };
    const priced = withStatus({ enabled: true, reason: null, estimate: { inputTokens: 3500, outputTokens: 450, cost: '0.0042' } });
    expect(priced).toContain('data-testid="customer-voice-estimate"');
    expect(text(priced)).toContain('Each run costs about $0.0042.');
    const unpriced = withStatus({ enabled: true, reason: null, estimate: { inputTokens: 3500, outputTokens: 450, cost: null } });
    expect(text(unpriced)).toContain('Each run is one AI call of about 3950 tokens.');
    // Status cache is scoped per org slug: Org A's estimate never bleeds into Org B.
    rpcState.client.clear();
    rpcState.client.setQueryData(statusKeyOf('org-a'), { enabled: true, reason: null, estimate: { inputTokens: 3500, outputTokens: 450, cost: '0.0042' } });
    const otherOrgHtml = renderToStaticMarkup(
      <QueryClientProvider client={rpcState.client}>
        <IntlProvider locale="en" messages={catalog('en')}>
          <MeetingCustomerVoice slug="org-b" />
        </IntlProvider>
      </QueryClientProvider>,
    );
    expect(otherOrgHtml).not.toContain('data-testid="customer-voice-estimate"');
    // AI off: the button and the code-only list stay, with no figure.
    for (const off of [{ enabled: false, reason: 'off', estimate: null }, { enabled: false, reason: 'budget', estimate: null }]) {
      const html = withStatus(off);
      expect(html).not.toContain('data-testid="customer-voice-estimate"');
      expect(html).toContain('data-testid="customer-voice-run"');
    }
  });

  it('names the coworker through the placeholder, never a literal name, and keeps the same keys in both languages', () => {
    expect(en.meetings.customerVoice.submit).toContain('{gm}');
    expect(viMessages.meetings.customerVoice.submit).toContain('{gm}');
    expect(Object.keys(viMessages.meetings.customerVoice).sort()).toEqual(Object.keys(en.meetings.customerVoice).sort());
    expect(Object.keys(viMessages.meetings.customerVoice.why).sort()).toEqual(Object.keys(en.meetings.customerVoice.why).sort());
    // A reason for every way the code-only list can stand in for Vy.
    expect(Object.keys(en.meetings.customerVoice.why).sort()).toEqual([...CUSTOMER_VOICE_WHY].sort());
    expect(Object.keys(viMessages.commands.meetings.customer_voice).sort()).toEqual(Object.keys(en.commands.meetings.customer_voice).sort());
  });
});

describe('CustomerVoiceResult', () => {
  const show = (a: CustomerVoiceAnswer, locale: 'en' | 'vi' = 'en') => render(<CustomerVoiceResult slug="acme" answer={a} />, locale);

  it('shows Vy\'s themes in order, each with the number of meetings and a link to each, and says they are Vy\'s', () => {
    const html = show(answer());
    expect(html).toContain('data-testid="customer-voice-panel"');
    expect(html).toContain('data-by="vy"');
    expect(html.match(/data-testid="customer-voice-theme"/g)).toHaveLength(2);
    const t = text(html);
    expect(t).toContain(catalog('en').meetings.customerVoice.byVy);
    expect(t).toContain('1. Khách chê giá cao.');
    expect(t).toContain('2. Khách lo giao hàng chậm.');
    expect(t.indexOf('Khách chê giá cao.')).toBeLessThan(t.indexOf('Khách lo giao hàng chậm.'));
    // The count is the one the server computed, written per theme.
    expect(t).toContain('In 2 meetings');
    // A theme that stands on one meeting is not said to be raised again and again.
    expect(t).toContain('Only in 1 meeting so far');
    expect(html.match(/data-testid="customer-voice-count"[^>]*data-count="2"/g)).toHaveLength(1);
    expect(t).toContain('Open meeting: Họp khách 1');
    expect(html).toContain(`href="/acme/meetings/${id(1)}"`);
    expect(html).toContain(`href="/acme/meetings/${id(2)}"`);
    expect(html).toContain(`href="/acme/meetings/${id(3)}"`);
    // Vy's own themes carry no note about the code-only list.
    expect(html).not.toContain('data-testid="customer-voice-rules"');
    expect(html).not.toContain('data-testid="customer-voice-term-row"');
    expect(t).toContain(en.meetings.customerVoice.private);
  });

  it('shows the code-only list of tracked words per customer meeting, and says it is the code\'s with the reason', () => {
    for (const why of CUSTOMER_VOICE_WHY) {
      const html = show(
        answer({
          by: 'rules',
          why,
          themes: [],
          terms: [
            { ...ref(1), hits: [{ term: 'giá', count: 3 }, { term: 'đối thủ', count: 1 }] },
            { ...ref(2), hits: [{ term: 'giao hàng', count: 2 }] },
          ],
        }),
      );
      expect(html).toContain('data-by="rules"');
      const t = text(html);
      expect(t).toContain(catalog('en').meetings.customerVoice.byRules);
      expect(t).toContain(catalog('en').meetings.customerVoice.rulesHint);
      expect(t).toContain(catalog('en').meetings.customerVoice.why[why]);
      expect(html.match(/data-testid="customer-voice-term-row"/g)).toHaveLength(2);
      expect(html.match(/data-testid="customer-voice-term-hit"/g)).toHaveLength(3);
      expect(html).not.toContain('data-testid="customer-voice-theme"');
    }
    const t = text(show(answer({ by: 'rules', why: 'off', themes: [], terms: [{ ...ref(1), hits: [{ term: 'giá', count: 3 }] }] })));
    expect(t).toContain('giá: 3 times');
    expect(t).toContain('Open meeting: Họp khách 1');
  });

  it('says so when no tracked word came up, and when there is no customer meeting at all', () => {
    const noTerms = show(answer({ by: 'rules', why: 'off', themes: [], terms: [] }));
    expect(noTerms).toContain('data-testid="customer-voice-no-terms"');
    expect(noTerms).not.toContain('data-testid="customer-voice-term-row"');
    const none = show(answer({ by: 'rules', why: null, themes: [], terms: [], meetings: 0, facts: 0, offered: 0 }));
    expect(none).toContain('data-testid="customer-voice-none"');
    expect(none).not.toContain('data-testid="customer-voice-no-terms"');
    expect(text(none)).toContain(en.meetings.customerVoice.none);
  });

  it('reads in Vietnamese too', () => {
    const t = text(show(answer({ by: 'rules', why: 'off', themes: [], terms: [{ ...ref(1), hits: [{ term: 'giá', count: 3 }] }] }), 'vi'));
    expect(t).toContain(catalog('vi').meetings.customerVoice.byRules);
    expect(t).toContain(catalog('vi').meetings.customerVoice.why.off);
    expect(t).toContain('giá: 3 lần');
    expect(t).toContain('Mở cuộc họp: Họp khách 1');
  });

  it('never shows more than the six themes the answer is bounded to', () => {
    expect(CUSTOMER_VOICE_THEMES_MAX).toBe(6);
    const themes = [1, 2, 3, 4, 5, 6].map((n) => ({ text: `Ý khách số ${n}.`, meetings: [ref(n)], count: 1 }));
    const html = show(answer({ themes }));
    expect(html.match(/data-testid="customer-voice-theme"/g)).toHaveLength(6);
  });

  it('says what was left out: a cut read, facts not sent to Vy and themes that failed the checks', () => {
    const quiet = show(answer());
    for (const testId of ['customer-voice-cut', 'customer-voice-not-given', 'customer-voice-dropped']) expect(quiet).not.toContain(`data-testid="${testId}"`);
    const html = show(answer({ cut: true, facts: 80, offered: 60, dropped: 2 }));
    expect(html).toContain('data-testid="customer-voice-cut"');
    expect(html).toContain('data-testid="customer-voice-not-given"');
    expect(html).toContain('data-testid="customer-voice-dropped"');
    expect(text(html)).toContain('20 points were not sent to');
    expect(text(html)).toContain('past the first 60');
    expect(text(html)).toContain('2 points from');
  });

  it('writes a theme or a meeting title as text and never as markup', () => {
    const html = show(answer({ themes: [{ text: '<script>alert(1)</script>', meetings: [{ ...ref(1), title: '<img src=x onerror=alert(1)>' }], count: 1 }] }));
    expect(html).not.toContain('<script');
    expect(html).not.toContain('<img');
    expect(html).toContain('&lt;script');
    expect(html).toContain('&lt;img');
  });
});

describe('MeetingCustomerVoice & CustomerVoiceResult DOM hardening (#10334)', () => {
  const domHarness = createScopedDomHarness(() => {
    rpcState.client.clear();
    rpcState.gatherCall.mockReset();
    rpcState.statusCall.mockReset();
    rpcState.copyCall.mockReset();
  });
  const mountedRoots: Root[] = [];

  beforeEach(() => {
    vi.useRealTimers();
    domHarness.installScopedDom();
    rpcState.client.clear();
    rpcState.gatherCall.mockReset();
    rpcState.statusCall.mockReset();
    rpcState.copyCall.mockReset();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    while (mountedRoots.length > 0) {
      const root = mountedRoots.pop()!;
      await act(async () => {
        root.unmount();
      });
    }
    await domHarness.teardownScopedDom();
  });

  function mount(initialNode: ReactNode, locale: 'en' | 'vi' = 'en') {
    const container = document.createElement('div') as unknown as FakeDomNode;
    document.body.appendChild(container as unknown as Node);
    const root = createRoot(container as unknown as Element);
    mountedRoots.push(root);
    const renderNode = async (node: ReactNode = initialNode) => {
      await act(async () => {
        root.render(
          <StrictMode>
            <QueryClientProvider client={rpcState.client}>
              <IntlProvider locale={locale} messages={catalog(locale)}>
                {node}
              </IntlProvider>
            </QueryClientProvider>
          </StrictMode>,
        );
      });
      await act(async () => {
        await flushMicrotasks();
      });
    };
    const unmount = async () => {
      const idx = mountedRoots.indexOf(root);
      if (idx >= 0) mountedRoots.splice(idx, 1);
      await act(async () => {
        root.unmount();
      });
    };
    return { container, render: renderNode, unmount };
  }

  it('prevents duplicate metered Vy runs on rapid double-click and releases the lock on settle', async () => {
    rpcState.client.setQueryData(statusKeyOf('acme'), {
      enabled: true,
      reason: null,
      estimate: { inputTokens: 2000, outputTokens: 300, cost: '0.0025' },
    });
    const first = createDeferred<CustomerVoiceAnswer>();
    const second = createDeferred<CustomerVoiceAnswer>();
    rpcState.gatherCall.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);

    const view = mount(<MeetingCustomerVoice slug="acme" />);
    await view.render();

    const runBtn = view.container.querySelector('[data-testid="customer-voice-run"]');
    expect(runBtn).not.toBeNull();
    expect(runBtn?.className).toContain('max-md:min-h-11');
    expect(runBtn?.getAttribute('aria-busy')).toBe('false');

    await act(async () => {
      clickNode(runBtn);
      clickNode(runBtn);
    });
    await act(async () => {
      await flushMicrotasks();
    });

    expect(rpcState.gatherCall).toHaveBeenCalledTimes(1);
    expect(view.container.querySelector('[data-testid="customer-voice-run"]')?.disabled).toBe(true);
    expect(view.container.querySelector('[data-testid="customer-voice-run"]')?.getAttribute('aria-busy')).toBe('true');
    expect(view.container.querySelector('[data-testid="customer-voice-live"]')?.textContent).toContain(
      catalog('en').meetings.customerVoice.running,
    );

    await act(async () => {
      first.resolve(answer());
      await flushMicrotasks();
    });

    const settledBtn = view.container.querySelector('[data-testid="customer-voice-run"]');
    expect(settledBtn?.disabled).toBe(false);
    expect(settledBtn?.getAttribute('aria-busy')).toBe('false');
    expect(view.container.querySelector('[data-testid="customer-voice-panel"]')).not.toBeNull();

    // After settle, a subsequent click starts a fresh run cleanly.
    await act(async () => {
      clickNode(settledBtn);
    });
    await act(async () => {
      await flushMicrotasks();
    });
    expect(rpcState.gatherCall).toHaveBeenCalledTimes(2);

    await act(async () => {
      second.resolve(answer());
      await flushMicrotasks();
    });
  });

  it('fences org slug switches for completed data, in-flight runs, A -> B -> A round-trips, and unmount', async () => {
    const orgAStatus: CustomerVoiceStatus = {
      enabled: true,
      reason: null,
      estimate: { inputTokens: 3000, outputTokens: 400, cost: '0.0042' },
    };
    const orgBStatus: CustomerVoiceStatus = { enabled: false, reason: 'off', estimate: null };
    rpcState.client.setQueryData(statusKeyOf('org-a'), orgAStatus);
    rpcState.client.setQueryData(statusKeyOf('org-b'), orgBStatus);

    const orgACompleted = answer({
      themes: [{ text: 'Org A confidential theme', meetings: [ref(1)], count: 1 }],
    });
    const orgBInFlight = createDeferred<CustomerVoiceAnswer>();
    const orgAStale = createDeferred<CustomerVoiceAnswer>();
    const unmountInFlight = createDeferred<CustomerVoiceAnswer>();
    rpcState.gatherCall
      .mockResolvedValueOnce(orgACompleted)
      .mockReturnValueOnce(orgBInFlight.promise)
      .mockReturnValueOnce(orgAStale.promise)
      .mockReturnValueOnce(unmountInFlight.promise);

    const view = mount(<MeetingCustomerVoice slug="org-a" />);
    await view.render();
    expect(view.container.querySelector('[data-testid="customer-voice-estimate"]')).not.toBeNull();

    // Complete a run in Org A.
    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="customer-voice-run"]'));
      await flushMicrotasks();
    });
    expect(view.container.textContent).toContain('Org A confidential theme');
    expect(view.container.querySelector('[data-testid="customer-voice-meeting-link"]')?.getAttribute('href')).toContain('/org-a/meetings/');

    // Switch to Org B: Org A's themes, links, and estimate clear immediately.
    await view.render(<MeetingCustomerVoice slug="org-b" />);
    expect(view.container.querySelector('[data-testid="customer-voice-panel"]')).toBeNull();
    expect(view.container.querySelector('[data-testid="customer-voice-estimate"]')).toBeNull();
    expect(view.container.textContent).not.toContain('Org A confidential theme');

    // Start an in-flight run in Org B, then switch back to Org A before it resolves.
    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="customer-voice-run"]'));
      await flushMicrotasks();
    });
    expect(view.container.querySelector('[data-testid="customer-voice-run"]')?.disabled).toBe(true);

    await view.render(<MeetingCustomerVoice slug="org-a" />);
    expect(view.container.querySelector('[data-testid="customer-voice-run"]')?.disabled).toBe(false);

    // Start a run in Org A, then switch Org A -> Org B -> Org A while both are in flight.
    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="customer-voice-run"]'));
      await flushMicrotasks();
    });
    await view.render(<MeetingCustomerVoice slug="org-b" />);
    await view.render(<MeetingCustomerVoice slug="org-a" />);

    const invalidateSpy = vi.spyOn(rpcState.client, 'invalidateQueries');
    await act(async () => {
      orgBInFlight.resolve(answer({ themes: [{ text: 'Late Org B leak', meetings: [ref(2)], count: 1 }] }));
      orgAStale.resolve(answer({ themes: [{ text: 'Stale Org A epoch leak', meetings: [ref(3)], count: 1 }] }));
      await flushMicrotasks();
    });

    expect(view.container.querySelector('[data-testid="customer-voice-panel"]')).toBeNull();
    expect(view.container.textContent).not.toContain('Late Org B leak');
    expect(view.container.textContent).not.toContain('Stale Org A epoch leak');
    expect(invalidateSpy).not.toHaveBeenCalled();

    // Start another run and unmount before it rejects: no state update or status invalidation occurs.
    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="customer-voice-run"]'));
      await flushMicrotasks();
    });
    await view.unmount();

    await act(async () => {
      unmountInFlight.reject(new Error('Late failure after unmount'));
      await flushMicrotasks();
    });
    expect(invalidateSpy).not.toHaveBeenCalled();
  });

  it('invalidates customerVoice.status when gather succeeds or fails so estimates and availability refresh', async () => {
    let statusCalls = 0;
    rpcState.statusCall.mockImplementation(async () => {
      statusCalls += 1;
      if (statusCalls === 1) {
        return { enabled: true, reason: null, estimate: { inputTokens: 3000, outputTokens: 400, cost: '0.0042' } };
      }
      return { enabled: false, reason: 'budget', estimate: null };
    });

    rpcState.gatherCall
      .mockResolvedValueOnce(answer())
      .mockRejectedValueOnce(new Error('Vy budget exhausted'));

    const invalidateSpy = vi.spyOn(rpcState.client, 'invalidateQueries');
    const view = mount(<MeetingCustomerVoice slug="acme" />);
    await view.render();

    expect(view.container.querySelector('[data-testid="customer-voice-estimate"]')?.textContent).toContain('$0.0042');

    // Run 1 succeeds -> invalidates status -> estimate disappears once budget is spent.
    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="customer-voice-run"]'));
      await flushMicrotasks();
    });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['meetings', 'customerVoice', 'status'] });
    expect(statusCalls).toBe(2);
    expect(view.container.querySelector('[data-testid="customer-voice-estimate"]')).toBeNull();

    // Run 2 fails -> still invalidates status and renders role="alert" outside aria-live="polite".
    invalidateSpy.mockClear();
    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="customer-voice-run"]'));
      await flushMicrotasks();
    });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['meetings', 'customerVoice', 'status'] });
    expect(statusCalls).toBe(3);
    const alert = view.container.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain('Vy budget exhausted');
    expect(alert?.closest('[aria-live]')).toBeNull();
  });

  it('clears copy feedback immediately whenever search text changes, term pills toggle, or filters reset', async () => {
    rpcState.copyCall.mockResolvedValue(true);

    // 1. Vy mode: search change, Escape clear, Clear button, and Reset filters all clear stale "Copied" feedback.
    const vyView = mount(<CustomerVoiceResult slug="acme" answer={answer()} />, 'vi');
    await vyView.render();

    await act(async () => {
      clickNode(vyView.container.querySelector('[data-testid="customer-voice-copy"]'));
      await flushMicrotasks();
    });
    expect(vyView.container.querySelector('[data-testid="customer-voice-copy-status"]')?.textContent).toBe(
      viMessages.meetings.customerVoice.copiedReportStatus,
    );

    const filterInput = vyView.container.querySelector('[data-testid="customer-voice-filter"]')!;
    await act(async () => {
      setFieldValue(filterInput, 'gia cao');
    });
    expect(vyView.container.querySelector('[data-testid="customer-voice-copy-status"]')?.textContent).toBe('');

    // Copy filtered result, then click Clear button -> copy feedback resets.
    await act(async () => {
      clickNode(vyView.container.querySelector('[data-testid="customer-voice-copy"]'));
      await flushMicrotasks();
    });
    expect(vyView.container.querySelector('[data-testid="customer-voice-copy-status"]')?.textContent).toBe(
      viMessages.meetings.customerVoice.copiedReportStatus,
    );
    await act(async () => {
      clickNode(vyView.container.querySelector('[data-testid="customer-voice-filter-clear"]'));
    });
    expect(vyView.container.querySelector('[data-testid="customer-voice-copy-status"]')?.textContent).toBe('');

    // Copy again, press Escape while non-empty -> copy feedback resets.
    await act(async () => {
      setFieldValue(filterInput, 'giao hang');
    });
    await act(async () => {
      clickNode(vyView.container.querySelector('[data-testid="customer-voice-copy"]'));
      await flushMicrotasks();
    });
    expect(vyView.container.querySelector('[data-testid="customer-voice-copy-status"]')?.textContent).toBe(
      viMessages.meetings.customerVoice.copiedReportStatus,
    );
    await act(async () => {
      filterInput.dispatchEvent({ type: 'keydown', key: 'Escape', isComposing: false, bubbles: true, cancelable: true });
    });
    expect(vyView.container.querySelector('[data-testid="customer-voice-copy-status"]')?.textContent).toBe('');

    // 2. Rules mode (AI off): term pill toggle and All pill clear stale copy feedback.
    const rulesAnswer = answer({
      by: 'rules',
      why: 'off',
      themes: [],
      terms: [
        { ...ref(1), hits: [{ term: 'giá', count: 3 }, { term: 'đối thủ', count: 1 }] },
        { ...ref(2), hits: [{ term: 'giao hàng', count: 2 }] },
      ],
    });
    await vyView.render(<CustomerVoiceResult slug="acme" answer={rulesAnswer} />);

    await act(async () => {
      clickNode(vyView.container.querySelector('[data-testid="customer-voice-copy"]'));
      await flushMicrotasks();
    });
    expect(vyView.container.querySelector('[data-testid="customer-voice-copy-status"]')?.textContent).toBe(
      viMessages.meetings.customerVoice.copiedReportStatus,
    );

    const pills = vyView.container.querySelectorAll('[data-testid="customer-voice-term-pill"]');
    const giaPill = pills.find((p) => p.getAttribute('data-term') === 'giá');
    await act(async () => {
      clickNode(giaPill);
    });
    expect(vyView.container.querySelector('[data-testid="customer-voice-copy-status"]')?.textContent).toBe('');

    // Copy on selected term, then click "All" pill -> clears copy feedback.
    await act(async () => {
      clickNode(vyView.container.querySelector('[data-testid="customer-voice-copy"]'));
      await flushMicrotasks();
    });
    expect(vyView.container.querySelector('[data-testid="customer-voice-copy-status"]')?.textContent).toBe(
      viMessages.meetings.customerVoice.copiedReportStatus,
    );
    await act(async () => {
      clickNode(vyView.container.querySelector('[data-testid="customer-voice-term-pill-all"]'));
    });
    expect(vyView.container.querySelector('[data-testid="customer-voice-copy-status"]')?.textContent).toBe('');

    // Empty-filter Reset button clears copy feedback and restores full list.
    await act(async () => {
      clickNode(vyView.container.querySelector('[data-testid="customer-voice-copy"]'));
      await flushMicrotasks();
    });
    await act(async () => {
      setFieldValue(vyView.container.querySelector('[data-testid="customer-voice-filter"]')!, 'khong khop');
    });
    await act(async () => {
      clickNode(vyView.container.querySelector('[data-testid="customer-voice-filter-reset"]'));
    });
    expect(vyView.container.querySelector('[data-testid="customer-voice-copy-status"]')?.textContent).toBe('');
    expect(vyView.container.querySelectorAll('[data-testid="customer-voice-term-row"]')).toHaveLength(2);
  });

  it('keeps interactive controls and nested copy status outside outer aria-live and avoids React key collisions on duplicate items', async () => {
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const duplicateVyAnswer = answer({
      themes: [
        { text: 'Khách hỏi chiết khấu.', meetings: [ref(1), ref(1)], count: 1 },
        { text: 'Khách hỏi chiết khấu.', meetings: [ref(1), ref(1)], count: 1 },
      ],
    });
    const duplicateRulesAnswer = answer({
      by: 'rules',
      why: 'off',
      themes: [],
      terms: [
        { ...ref(1), hits: [{ term: 'giá', count: 2 }, { term: 'giá', count: 1 }] },
        { ...ref(1), hits: [{ term: 'giao hàng', count: 3 }] },
      ],
    });
    rpcState.gatherCall.mockResolvedValueOnce(duplicateVyAnswer).mockResolvedValueOnce(duplicateRulesAnswer);

    const view = mount(<MeetingCustomerVoice slug="acme" />);
    await view.render();

    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="customer-voice-run"]'));
      await flushMicrotasks();
    });

    const runBtn = view.container.querySelector('[data-testid="customer-voice-run"]');
    const panelId = runBtn?.getAttribute('aria-controls');
    expect(panelId).toBeTruthy();

    const region = view.container.querySelector(`[id="${panelId as string}"]`);
    expect(region?.getAttribute('aria-live')).toBeNull();

    const liveStatus = view.container.querySelector('[data-testid="customer-voice-live"]');
    expect(liveStatus?.getAttribute('role')).toBe('status');
    expect(liveStatus?.getAttribute('aria-live')).toBe('polite');
    expect(liveStatus?.textContent).toContain(catalog('en').meetings.customerVoice.byVy);

    const filterInput = view.container.querySelector('[data-testid="customer-voice-filter"]');
    const copyBtn = view.container.querySelector('[data-testid="customer-voice-copy"]');
    const copyStatus = view.container.querySelector('[data-testid="customer-voice-copy-status"]');
    const themeList = view.container.querySelector('ol');

    expect(filterInput?.closest('[aria-live]')).toBeNull();
    expect(copyBtn?.closest('[aria-live]')).toBeNull();
    expect(themeList?.closest('[aria-live]')).toBeNull();
    expect(copyStatus?.getAttribute('role')).toBe('status');
    expect(copyStatus?.getAttribute('aria-live')).toBe('polite');
    expect(copyStatus?.parentElement?.closest('[aria-live]')).toBeNull();
    expect(view.container.querySelectorAll('[data-testid="customer-voice-theme"]')).toHaveLength(2);

    // Run again with duplicate Rules rows/hits -> term pills and list also stay outside outer aria-live with zero key warnings.
    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="customer-voice-run"]'));
      await flushMicrotasks();
    });
    const termPills = view.container.querySelector('[data-testid="customer-voice-term-pills"]');
    expect(termPills?.closest('[aria-live]')).toBeNull();
    expect(view.container.querySelectorAll('[data-testid="customer-voice-term-row"]')).toHaveLength(2);
    expect(view.container.querySelectorAll('[data-testid="customer-voice-term-hit"]')).toHaveLength(3);

    const keyWarnings = consoleErrorSpy.mock.calls.filter((args) =>
      args.some((arg) => typeof arg === 'string' && arg.toLowerCase().includes('same key')),
    );
    expect(keyWarnings).toHaveLength(0);
  });
});
