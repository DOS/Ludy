// SPDX-License-Identifier: AGPL-3.0-only
// UI tests for QuoteMinutesCheck (#6337): rendered with vi/en messages from QueryClient cache, no network.
import { QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { QuoteCheckAnswer, QuoteCheckStatus } from '@ludy/kernel-contract';
import { I18nProvider } from '../src/i18n/provider.tsx';
import { setActiveLocale } from '../src/i18n/runtime.ts';

const client = vi.hoisted(() => ({ current: null as unknown as import('@tanstack/react-query').QueryClient }));

vi.mock('@tanstack/react-router', () => ({
  Link: ({ children, className }: { children: React.ReactNode; className?: string }) => (
    <a href="#meeting" className={className}>
      {children}
    </a>
  ),
  useParams: () => ({ slug: 'cong-ty-mau' }),
}));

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

const { QuoteMinutesCheck, QuoteMinutesCheckResult, quoteCheckFailureKey } = await import('../src/components/quote-minutes-check.tsx');

const Q = '44444444-4444-4444-8444-444444444401';
const M = '11111111-1111-4111-8111-111111111101';

const statusOf = (over: Partial<QuoteCheckStatus> = {}): QuoteCheckStatus => ({
  quoteId: Q,
  available: true,
  enabled: true,
  reason: null,
  meetingCount: 2,
  estimate: { inputTokens: 1200, outputTokens: 600, cost: '2500' },
  ...over,
});

function render(node: React.ReactNode, locale: 'vi' | 'en' = 'vi'): string {
  setActiveLocale(locale);
  return renderToStaticMarkup(
    <QueryClientProvider client={client.current}>
      <I18nProvider>{node}</I18nProvider>
    </QueryClientProvider>,
  );
}

function showCard(st: QuoteCheckStatus | null, dirty = false, locale: 'vi' | 'en' = 'vi', aiOn = true): string {
  client.current.clear();
  if (st) client.current.setQueryData(['meetings', 'quoteCheck', 'status'], st);
  client.current.setQueryData(['ai', 'meter'], { aiOn, state: 'ok' });
  return render(<QuoteMinutesCheck quoteId={Q} dirty={dirty} />, locale);
}

const EM_OR_EN_DASH = /[\u2014\u2013]/;

describe('QuoteMinutesCheck', () => {
  it('hides when unavailable (no_crm, not_draft, no_meetings, no_minutes) and renders cleanly when ready in vi and en', () => {
    for (const reason of ['no_crm', 'not_draft', 'no_meetings', 'no_minutes'] as const) {
      expect(showCard(statusOf({ available: false, enabled: false, reason, meetingCount: 0, estimate: null }))).toBe('');
    }
    const viHtml = showCard(statusOf(), false, 'vi');
    expect(viHtml).toContain('data-testid="quote-minutes-check"');
    expect(viHtml).toContain('data-testid="quote-minutes-check-button"');
    expect(viHtml).toContain('min-h-11');
    expect(viHtml).toContain('role="status"');
    expect(viHtml).toContain('aria-live="polite"');
    expect(viHtml).toContain('data-testid="quote-minutes-estimate"');
    expect(viHtml).not.toMatch(EM_OR_EN_DASH);

    const enHtml = showCard(statusOf(), false, 'en');
    expect(enHtml).toContain('Check against published meeting minutes');
    expect(enHtml).toContain('Check against minutes');
    expect(enHtml).not.toMatch(EM_OR_EN_DASH);
  });

  it('disables on unsaved dirty quote edits and shows dirtyHint without blocking reason', () => {
    const html = showCard(statusOf(), true, 'vi');
    expect(html).toContain('data-testid="quote-minutes-dirty"');
    expect(html).toContain('disabled=""');
    expect(html).not.toContain('data-testid="quote-minutes-blocked"');
  });

  it('keeps button focusable with aria-disabled and blocked reason when gated (off, forbidden, paused, budget)', () => {
    for (const reason of ['off', 'forbidden', 'paused', 'budget'] as const) {
      for (const locale of ['vi', 'en'] as const) {
        const html = showCard(statusOf({ available: true, enabled: false, reason, estimate: null }), false, locale);
        expect(html).toContain('data-testid="quote-minutes-blocked"');
        expect(html).toContain('aria-disabled="true"');
        expect(html).not.toContain('disabled=""');
        expect(html).not.toMatch(EM_OR_EN_DASH);
      }
    }
  });

  it('renders checked discrepancies, none, failed states, and touch targets cleanly', () => {
    client.current.clear();
    const answer: QuoteCheckAnswer = {
      state: 'checked',
      errorCode: null,
      dropped: 1,
      discrepancies: [
        {
          field: 'line',
          lineNo: 1,
          quoteSnippet: '#1: Gói CRM | =10000000',
          citation: {
            kind: 'decision',
            meetingId: M,
            heldOn: '2026-11-20',
            decisionIndex: 1,
            text: 'Chốt giảm giá 10% cho Gói CRM.',
          },
          why: 'Dòng 1 chưa giảm giá 10% theo quyết định cuộc họp.',
        },
      ],
    };
    const checkedVi = render(<QuoteMinutesCheckResult answer={answer} meetingCount={2} slug="cong-ty-mau" />, 'vi');
    expect(checkedVi).toContain('data-testid="quote-minutes-check-results"');
    expect(checkedVi).toContain('data-testid="quote-minutes-discrepancy"');
    expect(checkedVi).toContain('#1: Gói CRM | =10000000');
    expect(checkedVi).toContain('Chốt giảm giá 10% cho Gói CRM.');
    expect(checkedVi).toContain('min-h-11');
    expect(checkedVi).not.toMatch(EM_OR_EN_DASH);

    const noneEn = render(
      <QuoteMinutesCheckResult answer={{ state: 'none', errorCode: null, discrepancies: [], dropped: 0 }} meetingCount={2} slug="cong-ty-mau" />,
      'en',
    );
    expect(noneEn).toContain('data-testid="quote-minutes-check-none"');
    expect(noneEn).not.toContain('quote-minutes-check-cut');
    // What the per-meeting caps left unread is said under a result of no discrepancy, and under found ones (#7623).
    const cutEn = render(
      <QuoteMinutesCheckResult answer={{ state: 'none', errorCode: null, discrepancies: [], dropped: 0, cut: 4 }} meetingCount={2} slug="cong-ty-mau" />,
      'en',
    );
    expect(cutEn).toContain('data-testid="quote-minutes-check-cut"');
    expect(cutEn).toContain('4 decisions or action items of these meetings were');
    const cutOneEn = render(
      <QuoteMinutesCheckResult answer={{ state: 'none', errorCode: null, discrepancies: [], dropped: 0, cut: 1 }} meetingCount={1} slug="cong-ty-mau" />,
      'en',
    );
    expect(cutOneEn).toContain('1 decision or action item of these meetings was');
    const cutVi = render(
      <QuoteMinutesCheckResult answer={{ state: 'none', errorCode: null, discrepancies: [], dropped: 0, cut: 4 }} meetingCount={2} slug="cong-ty-mau" />,
      'vi',
    );
    expect(cutVi).toContain('Có 4 quyết định hoặc việc cần làm');
    expect(cutVi).not.toMatch(EM_OR_EN_DASH);
    expect(noneEn).not.toMatch(EM_OR_EN_DASH);

    const failedVi = render(
      <QuoteMinutesCheckResult answer={{ state: 'failed', errorCode: 'QUOTE_CHECK_TIMEOUT', discrepancies: [], dropped: 0 }} meetingCount={2} slug="cong-ty-mau" />,
      'vi',
    );
    expect(failedVi).toContain('quá thời gian');
    const ungroundedEn = render(
      <QuoteMinutesCheckResult answer={{ state: 'failed', errorCode: 'QUOTE_CHECK_UNGROUNDED', discrepancies: [], dropped: 2 }} meetingCount={2} slug="cong-ty-mau" />,
      'en',
    );
    expect(ungroundedEn).toContain('none had grounded backing');
    expect(quoteCheckFailureKey('QUOTE_CHECK_TIMEOUT')).toBe('QUOTE_CHECK_TIMEOUT');
    expect(quoteCheckFailureKey('QUOTE_CHECK_UNGROUNDED')).toBe('QUOTE_CHECK_UNGROUNDED');
    expect(quoteCheckFailureKey('UNKNOWN')).toBe('default');
  });
});
