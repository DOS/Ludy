// SPDX-License-Identifier: AGPL-3.0-only
// The window of the question across all meetings (A3e, #9236), in English and Vietnamese: the selector in the box above the meetings list with its four windows ("all" by default), shown only when Vy can be asked, the
// labels the member reads, and the short note that says the search used its whole reach before the window's start. The box as it was (label, hint, button) is unchanged. Rendered on the server.
import { QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ReactNode } from 'react';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import { ASK_WINDOWS, type AskStatus } from '@ludy/kernel-contract';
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
vi.mock('../src/i18n/provider.tsx', () => ({ useFormat: () => ({ date: (v: string) => `date:${v.slice(0, 10)}`, aiAmount: (v: string) => `$${v}`, number: (v: number | bigint | string) => String(v) }) }));
vi.mock('@tanstack/react-router', async (importOriginal) => {
  const { createElement } = await import('react');
  return {
    ...(await importOriginal<object>()),
    useParams: () => ({ slug: 'acme' }),
    Link: ({ children, to, ...rest }: { children?: ReactNode; to: string } & Record<string, unknown>) => createElement('a', { href: to, ...rest }, children),
  };
});

const { AskReachNote, MeetingAsk } = await import('../src/components/meeting-ask.tsx');

const STATUS: AskStatus = { enabled: true, reason: null, estimate: { inputTokens: 6800, outputTokens: 600, cost: '0.0123' } };
const METER = { aiOn: true, state: 'ok', percent: 10, scope: null, resetAt: '2026-12-01T00:00:00Z' };

function render(node: ReactNode, locale: 'en' | 'vi' = 'en') {
  return renderToStaticMarkup(
    <QueryClientProvider client={client.current}>
      <IntlProvider locale={locale} messages={catalog(locale)}>
        {node}
      </IntlProvider>
    </QueryClientProvider>,
  );
}
const box = (locale: 'en' | 'vi' = 'en', status: AskStatus = STATUS) => {
  client.current.clear();
  client.current.setQueryData(['meetings', 'ask', 'status'], status);
  client.current.setQueryData(['ai', 'meter'], METER);
  return render(<MeetingAsk slug="acme" />, locale);
};

describe('the window selector', () => {
  it('shows in the box with the four windows, "all" chosen, in English', () => {
    const html = box('en');
    expect(html).toContain('data-testid="meeting-ask-window"');
    expect(html).toContain('Ask within');
    for (const label of ['The last 30 days', 'The last 90 days', 'This quarter', 'All time']) expect(html, label).toContain(label);
    for (const window of ASK_WINDOWS) expect(html, window).toContain(`value="${window}"`);
    const chosen = html.match(/<option\b[^>]*\bselected\b[^>]*>/g) ?? [];
    expect(chosen).toHaveLength(1);
    expect(chosen[0]).toContain('value="all"');
  });

  it('reads in Vietnamese', () => {
    const html = box('vi');
    expect(html).toContain('Hỏi trong');
    for (const label of ['30 ngày qua', '90 ngày qua', 'Quý này', 'Tất cả']) expect(html, label).toContain(label);
  });

  it('is not shown when Vy cannot be asked: the plain search takes no window', () => {
    const html = box('en', { enabled: false, reason: 'paused', estimate: null });
    expect(html).not.toContain('data-testid="meeting-ask-window"');
    expect(html).toContain('data-testid="meeting-ask-blocked"');
  });

  it('keeps the box as it was: the label, the hint and the button are still there, and no cap note shows before a question', () => {
    const html = box('en');
    expect(html).toContain('Ask about your meetings');
    expect(html).toContain('data-testid="meeting-ask"');
    expect(html).not.toContain('data-testid="meeting-ask-cut"');
  });
});

describe('the reach note', () => {
  it('says that only the newest matching lines were searched, in both languages', () => {
    const en = render(<AskReachNote />, 'en');
    expect(en).toContain('data-testid="meeting-ask-cut"');
    expect(en).toContain('Only the 200 newest matching lines were searched');
    expect(render(<AskReachNote />, 'vi')).toContain('Chỉ tìm trong 200 dòng khớp mới nhất');
  });
});
