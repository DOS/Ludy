// SPDX-License-Identifier: AGPL-3.0-only
// The notice of the batch bank matching (#8167): finance.bank.match_groups reads the first 500 OPEN lines of the month and says `more` when the month holds more. The card used to return nothing when no line was clean
// or to look at, which hid the notice and read as "nothing to match" while open lines were left unread; the notice now stands on its own, and with lines it still follows them. With nothing to show and nothing cut,
// the card stays out of the way.
import { QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToString } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const cache = vi.hoisted(() => ({ current: null as unknown as import('@tanstack/react-query').QueryClient }));

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const { createElement } = await import('react');
  return { ...(await importOriginal<object>()), Link: ({ children }: { children?: ReactNode }) => createElement('a', null, children) };
});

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

const { BankMatchGroups } = await import('../src/components/bank-match-groups.tsx');
const { catalog } = await import('../src/i18n/runtime.ts');

const NOTICE_VI = 'Chỉ xét 500 dòng chưa xử lý đầu của tháng; còn dòng chưa xử lý khác chưa được xét.';
const NOTICE_EN = 'Only the first 500 open lines of the month are looked at; there are more open lines.';

const lookLine = {
  line: { id: '0190a000-0000-7000-8000-0000000000c1', date: '2026-11-05', description: 'chuyen khoan', amount: '-1000000', balance: null, reference: null, ambiguous: false, importId: '0190a000-0000-7000-8000-0000000000d1', state: { status: 'open' } },
  voucher: null,
  suggested: null,
  candidates: [],
  why: null,
};

function render(data: { clean: unknown[]; look: unknown[]; more: boolean }, locale: 'vi' | 'en'): string {
  cache.current.clear();
  cache.current.setQueryData(['bank', 'matchGroups'], data, { updatedAt: 1000 });
  return renderToString(
    <QueryClientProvider client={cache.current}>
      <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
        <BankMatchGroups slug="acme" bankAccount="1121" month="2026-11" canApprove />
      </IntlProvider>
    </QueryClientProvider>,
  );
}

beforeEach(() => cache.current?.clear());

describe('the notice of the batch bank matching (#8167)', () => {
  it('shows the notice on its own when more open lines exist and none of the first 500 gave a match', () => {
    const vi = render({ clean: [], look: [], more: true }, 'vi');
    expect(vi).toContain('data-testid="match-groups"');
    expect(vi).toContain('data-testid="match-more"');
    expect(vi).toContain(NOTICE_VI);
    expect(render({ clean: [], look: [], more: true }, 'en')).toContain(NOTICE_EN);
  });

  it('shows nothing when there is nothing to match and nothing was cut', () => {
    expect(render({ clean: [], look: [], more: false }, 'vi')).toBe('');
  });

  it('still shows the notice after the lines that need a look', () => {
    const html = render({ clean: [], look: [lookLine], more: true }, 'en');
    expect(html).toContain('data-testid="match-look-line"');
    expect(html).toContain(NOTICE_EN);
    expect(render({ clean: [], look: [lookLine], more: false }, 'en')).not.toContain('data-testid="match-more"');
  });
});
