// SPDX-License-Identifier: AGPL-3.0-only
// The "needs" section of the sales call insights card (L26, #9278), in Vietnamese and English: it comes first, shows its items with the same citation chips as the other sections, escapes text, and shows nothing when the
// list is empty or absent (the same empty state as the other sections). The tests of the other sections are in meeting-sales-insight.test.tsx and are unchanged. Rendered on the server.
import { QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import type { SalesInsightAnswer } from '@ludy/kernel-contract';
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

const { SalesInsightResult } = await import('../src/components/meeting-sales-insight.tsx');

const wrap = (node: React.ReactNode, locale: 'en' | 'vi' = 'vi') =>
  renderToStaticMarkup(
    <QueryClientProvider client={client.current}>
      <IntlProvider locale={locale} timeZone="Asia/Ho_Chi_Minh" messages={catalog(locale)}>
        {node}
      </IntlProvider>
    </QueryClientProvider>,
  );

const sampleAnswer = (over: Partial<SalesInsightAnswer> = {}): SalesInsightAnswer => ({
  state: 'ready',
  errorCode: null,
  deal: { id: 'd1', title: 'Hợp đồng phần mềm kế toán', stage: 'Báo giá' },
  customerTalkShare: null,
  needs: [{ text: 'Cần phần mềm chạy được trên <b>điện thoại</b>.', citations: [{ lineId: 'line-0', seconds: 12, speakerLabel: 'Anh Minh' }] }],
  concerns: [{ text: 'Khách lo ngại phí triển khai ban đầu cao.', citations: [{ lineId: 'line-1', seconds: 45, speakerLabel: 'Anh Minh' }] }],
  buyingSignals: [],
  nextSteps: [],
  dropped: 0,
  ...over,
});

describe('the needs section', () => {
  it('comes first, before the concerns, with its heading in both languages', () => {
    const vi = wrap(<SalesInsightResult answer={sampleAnswer()} onJump={() => undefined} />, 'vi');
    expect(vi).toContain('data-testid="sales-insight-needs"');
    expect(vi).toContain('Nhu cầu của khách');
    expect(vi.indexOf('data-testid="sales-insight-needs"')).toBeLessThan(vi.indexOf('data-testid="sales-insight-concerns"'));
    const en = wrap(<SalesInsightResult answer={sampleAnswer()} onJump={() => undefined} />, 'en');
    expect(en).toContain('Customer needs');
    expect(en.indexOf('data-testid="sales-insight-needs"')).toBeLessThan(en.indexOf('data-testid="sales-insight-concerns"'));
  });

  it('shows each need with a citation chip that opens the transcript at its line, and escapes its text', () => {
    const html = wrap(<SalesInsightResult answer={sampleAnswer()} onJump={() => undefined} />, 'vi');
    expect(html).toContain('data-line-id="line-0"');
    expect(html).toContain('0:12');
    expect(html).toContain('&lt;b&gt;điện thoại&lt;/b&gt;');
    expect(html).not.toContain('<b>điện thoại</b>');
  });

  it('shows no needs section when the list is empty or absent, and the other sections stay as they were', () => {
    for (const needs of [[], undefined] as const) {
      const html = wrap(<SalesInsightResult answer={sampleAnswer({ needs: needs as SalesInsightAnswer['needs'] })} onJump={() => undefined} />, 'vi');
      expect(html).not.toContain('data-testid="sales-insight-needs"');
      expect(html).toContain('data-testid="sales-insight-concerns"');
    }
  });

  it('keeps the empty state of a run that found nothing, with or without the needs list', () => {
    for (const needs of [[], undefined] as const) {
      const html = wrap(<SalesInsightResult answer={sampleAnswer({ state: 'none', needs: needs as SalesInsightAnswer['needs'], concerns: [] })} onJump={() => undefined} />, 'en');
      expect(html).toContain('data-testid="sales-insight-none"');
      expect(html).not.toContain('data-testid="sales-insight-needs"');
    }
  });

  it('has the heading and the count in both languages', () => {
    const viCard = (catalog('vi') as unknown as { meetings: { salesInsight: { sections: { needs: string }; foundNeeds: string } } }).meetings.salesInsight;
    const enCard = (catalog('en') as unknown as { meetings: { salesInsight: { sections: { needs: string }; foundNeeds: string } } }).meetings.salesInsight;
    expect(viCard.sections.needs).toBe('Nhu cầu của khách');
    expect(enCard.sections.needs).toBe('Customer needs');
    expect(viCard.foundNeeds).toContain('{needs');
    expect(enCard.foundNeeds).toContain('{needs');
  });
});
