// SPDX-License-Identifier: AGPL-3.0-only
// "What customers said this month" on the meetings page (#9050): one button that stays when AI is off, with a polite live region for the answer and a phone-size target; the panel shows Vy's themes, each with the
// meetings its citations name and their count (code's work), or the code-only list of tracked words per customer meeting, and says whether the list is Vy's or the code's and why. Rendered on the server.
import { QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import { CUSTOMER_VOICE_THEMES_MAX, CUSTOMER_VOICE_WHY, type CustomerVoiceAnswer } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';

const client = vi.hoisted(() => ({ current: null as unknown as import('@tanstack/react-query').QueryClient }));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  client.current = new QC();
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') return () => ({ queryKey: path, queryFn: () => Promise.reject(new Error('not fetched')) });
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return { orpc: node([]), queryClient: client.current, errorMessage: String };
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

const { MeetingCustomerVoice, CustomerVoiceResult } = await import('../src/components/meeting-customer-voice.tsx');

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
  client.current.clear();
  return renderToStaticMarkup(
    <QueryClientProvider client={client.current}>
      <IntlProvider locale={locale} messages={catalog(locale)}>
        {node}
      </IntlProvider>
    </QueryClientProvider>,
  );
}
const text = (html: string) => html.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ');

describe('MeetingCustomerVoice', () => {
  it('has one labelled button, at least 44 px on a phone, that controls a polite live region that is there from the start', () => {
    const html = render(<MeetingCustomerVoice slug="acme" />);
    expect(html.match(/data-testid="customer-voice-run"/g)).toHaveLength(1);
    expect(html).toMatch(/<button[^>]*type="button"/);
    expect(html).toContain('max-md:min-h-11');
    const controls = /data-testid="customer-voice-run"[^>]*aria-controls="([^"]+)"|aria-controls="([^"]+)"[^>]*data-testid="customer-voice-run"/.exec(html);
    const panelId = controls?.[1] ?? controls?.[2];
    expect(panelId).toBeTruthy();
    // The live region is the element that carries that id (found by its tag text, no pattern built from the id).
    const region = (html.match(/<div[^>]*>/g) ?? []).find((tag) => tag.includes(`id="${panelId as string}"`));
    expect(region).toContain('aria-live="polite"');
    // Nothing is shown before the click.
    expect(html).not.toContain('data-testid="customer-voice-panel"');
    expect(text(html)).toContain(catalog('en').meetings.customerVoice.submit);
    expect(text(html)).toContain(catalog('en').meetings.customerVoice.title);
    expect(text(render(<MeetingCustomerVoice slug="acme" />, 'vi'))).toContain(catalog('vi').meetings.customerVoice.submit);
  });

  it('says what one run costs when Vy may be asked, in tokens when there is no price, and nothing when it may not', () => {
    const withStatus = (status: unknown) => {
      client.current.clear();
      client.current.setQueryData(['meetings', 'customerVoice', 'status'], status);
      return renderToStaticMarkup(
        <QueryClientProvider client={client.current}>
          <IntlProvider locale="en" messages={catalog('en')}>
            <MeetingCustomerVoice slug="acme" />
          </IntlProvider>
        </QueryClientProvider>,
      );
    };
    const priced = withStatus({ enabled: true, reason: null, estimate: { inputTokens: 3500, outputTokens: 450, cost: '0.0042' } });
    expect(priced).toContain('data-testid="customer-voice-estimate"');
    expect(text(priced)).toContain('Each run costs about $0.0042.');
    const unpriced = withStatus({ enabled: true, reason: null, estimate: { inputTokens: 3500, outputTokens: 450, cost: null } });
    expect(text(unpriced)).toContain('Each run is one AI call of about 3950 tokens.');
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
