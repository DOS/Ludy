// SPDX-License-Identifier: AGPL-3.0-only
// The reconciliation card of the Bank screen and the brief in Vy's pack (#14426): the figures, the reasons, the one thing
// to fix first, and definitions kept behind (i).
import { QueryClientProvider } from '@tanstack/react-query';
import type { ReactElement } from 'react';
import { renderToString } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { BankReconciliationSummary } from '@ludy/kernel-contract';

const cache = vi.hoisted(() => ({ current: null as unknown as import('@tanstack/react-query').QueryClient }));

vi.mock('../src/components/entity-switcher.tsx', () => ({
  useChosenEntity: () => ({ ready: true, legalEntityId: '0190a000-0000-7000-8000-000000000001', entities: [] }),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  cache.current = new QC();
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') return () => ({ queryKey: path, queryFn: () => Promise.reject(new Error('not fetched')), retryOnMount: false });
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return { orpc: node([]), queryClient: cache.current, client: {}, errorMessage: String, isStepUpRequired: () => false };
});

const { BankReconciliationBriefView, BankReconciliationCard } = await import('../src/components/bank-reconciliation-card.tsx');
const { catalog } = await import('../src/i18n/runtime.ts');

const summary: BankReconciliationSummary = {
  legalEntityId: '0190a000-0000-7000-8000-000000000001',
  windowDays: 30,
  totalLines: 10,
  openCount: 5,
  proposedCount: 1,
  reconciledCount: 4,
  cleanCount: 6,
  autoMatchRatePct: 66.7,
  lookCount: 2,
  look: { several: 0, weak: 2, no_invoice: 0, duplicate: 0 },
  noCandidateCount: 1,
  suggestionDecidedCount: 4,
  overriddenCount: 1,
  rejectedCount: 0,
  reversedCount: 0,
  falseMatchRatePct: 25,
  exceptionsHandledCount: 2,
  medianExceptionSeconds: 7200,
  zeroAiMatchedCount: 3,
  zeroAiMatchRatePct: 75,
  aiCost: { visible: true, calls: 2, total: '0.02', perReconciledLine: '0.005' },
  memo: { missingReferenceCount: 3, missingReferencePct: 30, exceptionsMissingReferenceCount: 3, guidance: 'add_reference' },
  truncated: false,
};

const render = (node: ReactElement, locale: 'vi' | 'en') =>
  renderToString(
    <QueryClientProvider client={cache.current}>
      <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
        {node}
      </IntlProvider>
    </QueryClientProvider>,
  );
function card(data: BankReconciliationSummary, locale: 'vi' | 'en' = 'en'): string {
  cache.current.setQueryData(['bank', 'reconciliationSummary'], data);
  return render(<BankReconciliationCard />, locale);
}

beforeEach(() => cache.current?.clear());

describe('the reconciliation card (#14426)', () => {
  it('shows the figures, only the reasons that occur, and what to fix first', () => {
    const html = card(summary);
    for (const id of ['auto-match', 'false-match', 'exception-time', 'memo', 'zero-ai']) expect(html).toContain(`data-testid="bank-reconciliation-${id}"`);
    // The number format follows the app's own locale, not this test's provider.
    expect(html).toMatch(/66[.,]7%/);
    expect(html).toContain('2 hours');
    expect(html).toContain('3 of 4 lines');
    expect(html).toMatch(/AI cost per line: 0[.,]005/);
    expect(html).toContain('Not certain enough: 2');
    expect(html).toContain('Party not known: 1');
    expect(html).not.toContain('Possible duplicate');
    expect(html).toContain('Fix first: ask customers');
  });

  it('keeps the definitions behind (i)', () => {
    const html = card(summary);
    expect(html.match(/data-slot="info-popover-trigger"/g)).toHaveLength(5);
    expect(html).not.toContain('The median time from importing');
  });

  it('shows the count instead of the cost when the caller may not see it', () => {
    const html = card({ ...summary, aiCost: { visible: false, calls: null, total: null, perReconciledLine: null } });
    expect(html).not.toContain('AI cost');
    expect(html).toContain('3 of 4 lines');
  });

  it('says so when no line was imported, and when the read was cut', () => {
    expect(card({ ...summary, totalLines: 0 }, 'vi')).toContain('Chưa có dòng sao kê nào được nhập trong 30 ngày gần đây.');
    expect(card({ ...summary, totalLines: 1000, truncated: true })).toContain('Only the newest 1,000 lines');
  });

  it('gives the brief of the pack in Vietnamese', () => {
    const html = render(
      <BankReconciliationBriefView
        brief={{
          windowDays: 30,
          totalLines: 10,
          reconciledCount: 4,
          autoMatchRatePct: 66.7,
          falseMatchRatePct: null,
          medianExceptionSeconds: null,
          zeroAiMatchRatePct: 75,
          look: summary.look,
          noCandidateCount: 0,
          missingReferencePct: 30,
          guidance: 'add_reference',
          truncated: false,
        }}
      />,
      'vi',
    );
    expect(html).toMatch(/Khớp chắc chắn 66[.,]7%/);
    expect(html).toContain('gợi ý bị sửa --');
    expect(html).toContain('Nên làm trước');
  });
});
