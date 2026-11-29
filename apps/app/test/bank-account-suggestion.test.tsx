// SPDX-License-Identifier: AGPL-3.0-only
// The account suggested for the voucher of an open bank line that names no party (#5421), rendered on the server with the answer of bank.accountSuggest seeded in the cache: a keyword's pick and the finance coworker's pick
// each show the account, where it comes from and a button to use it; with nothing suggested, the suggestion already in the form, or while loading, nothing is rendered; the component never changes the form by itself (the
// button is the only way), and asks only for the line.
import { QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { BankAccountSuggestion as Answer } from '@ludy/kernel-contract';

const cache = vi.hoisted(() => ({ current: null as unknown as import('@tanstack/react-query').QueryClient, calls: [] as string[] }));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  cache.current = new QC();
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') return (opts: { input?: unknown }) => (cache.calls.push(JSON.stringify(opts.input)), { queryKey: path, queryFn: () => Promise.reject(new Error('not fetched')) });
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return { orpc: node([]), queryClient: cache.current };
});

const { BankAccountSuggestion } = await import('../src/components/bank-account-suggestion.tsx');
const { I18nProvider } = await import('../src/i18n/provider.tsx');
const { setActiveLocale } = await import('../src/i18n/runtime.ts');

const lineId = '00000000-0000-4000-8000-0000000000a2';
const LEARNED: Answer = { ai: 'none', suggestion: { account: '635', name: 'Chi phí tài chính', source: 'learned' } };
const KEYWORD: Answer = { ai: 'none', suggestion: { account: '6422', name: 'Chi phí quản lý doanh nghiệp', source: 'keyword' } };
const PICKED: Answer = { ai: 'used', suggestion: { account: '635', name: 'Chi phí tài chính', source: 'ai' } };

function render(answer: Answer | null, locale: 'vi' | 'en', current = '331'): string {
  setActiveLocale(locale);
  if (answer) cache.current.setQueryData(['bank', 'accountSuggest'], answer);
  return renderToStaticMarkup(
    <QueryClientProvider client={cache.current}>
      <I18nProvider>
        <BankAccountSuggestion bankLineId={lineId} currentAccount={current} onUse={() => undefined} />
      </I18nProvider>
    </QueryClientProvider>,
  );
}

describe('the account suggested under the lines of a voucher made from a bank line', () => {
  beforeEach(() => {
    cache.current.clear();
    cache.calls.length = 0;
  });

  it('shows a learned pick with its account, earlier-voucher provenance and a button to use it, in both languages', () => {
    const vi_ = render(LEARNED, 'vi');
    expect(vi_).toContain('data-testid="bank-account-suggestion"');
    expect(vi_).toContain('role="note"');
    expect(vi_).toContain('Gợi ý tài khoản 635 (Chi phí tài chính) theo chứng từ tương tự đã duyệt trước đây');
    expect(vi_).toContain('Dùng tài khoản 635');
    expect(vi_.toLowerCase()).not.toContain('trợ lý');
    cache.current.clear();
    const en = render(LEARNED, 'en');
    expect(en).toContain('Suggested account 635 (Chi phí tài chính), learned from an earlier approved voucher');
    expect(en).toContain('Use account 635');
    expect(en.toLowerCase()).not.toContain('coworker');
  });

  it('shows a keyword pick with its account, where it comes from and a button to use it, in both languages', () => {
    const vi_ = render(KEYWORD, 'vi');
    expect(vi_).toContain('data-testid="bank-account-suggestion"');
    expect(vi_).toContain('role="note"');
    expect(vi_).toContain('Gợi ý tài khoản 6422 (Chi phí quản lý doanh nghiệp) theo từ khóa');
    expect(vi_).toContain('Dùng tài khoản 6422');
    cache.current.clear();
    const en = render(KEYWORD, 'en');
    expect(en).toContain('Suggested account 6422 (Chi phí quản lý doanh nghiệp)');
    expect(en).toContain('Use account 6422');
  });

  it('names the coworker, never an assistant, for the model pick, and says it is only a suggestion', () => {
    const en = render(PICKED, 'en');
    expect(en).toContain('your AI coworker');
    expect(en).toContain('account 635 (Chi phí tài chính)');
    expect(en).toContain('only a suggestion');
    cache.current.clear();
    const vi_ = render(PICKED, 'vi');
    expect(vi_).toContain('đồng nghiệp AI');
    expect(vi_).toContain('chỉ là gợi ý');
    expect(vi_.toLowerCase()).not.toContain('trợ lý');
  });

  it('asks only for the line', () => {
    render(KEYWORD, 'en');
    expect(cache.calls).toEqual([JSON.stringify({ bankLineId: lineId })]);
  });

  it('shows nothing with no suggestion (AI off, busy, over budget, refused, or nothing to offer), when the form already has that account, and while loading', () => {
    for (const ai of ['off', 'busy', 'budget', 'failed', 'none'] as const) {
      cache.current.clear();
      expect(render({ ai, suggestion: null }, 'en')).toBe('');
    }
    cache.current.clear();
    expect(render(KEYWORD, 'en', '6422')).toBe('');
    cache.current.clear();
    expect(render(null, 'en')).toBe('');
  });
});
