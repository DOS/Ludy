// SPDX-License-Identifier: AGPL-3.0-only
// Mounted DOM test for the per-payout PIT form of the post-seal expense card (#13153): the figures come only from what
// the accountant enters, never from the contract total.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../src/i18n/provider.tsx';
import { activeLocale, setActiveLocale } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const testState = vi.hoisted(() => ({
  qc: null as unknown as QueryClient,
  modules: ['sign', 'finance'] as string[],
}));

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ modules: testState.modules }),
}));

vi.mock('../src/lib/org-modules.ts', async () => {
  const actual = await vi.importActual<typeof import('../src/lib/org-modules.ts')>('../src/lib/org-modules.ts');
  return {
    ...actual,
    installedModules: () => testState.modules,
  };
});

vi.mock('@tanstack/react-router', () => ({
  useParams: () => ({ slug: 'acme' }),
  useNavigate: () => vi.fn(),
  Link: ({ children, to, ...rest }: { children?: unknown; to?: string; [k: string]: unknown }) => (
    <a href={typeof to === 'string' ? to : '#'} {...rest}>
      {children as never}
    </a>
  ),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  testState.qc = new QC({ defaultOptions: { queries: { retry: false } } });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (options?: { input?: unknown }) => ({
            queryKey: options?.input === undefined ? path : [...path, options.input],
            queryFn: () => Promise.reject(new Error('not fetched')),
          });
        }
        if (prop === 'mutationOptions') return () => ({ mutationFn: () => Promise.resolve({}) });
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    queryClient: testState.qc,
    client: {},
    clientForOrg: () => ({}),
    orglessClient: {},
    getCurrentOrg: () => 'acme',
    errorMessage: (e: unknown) => String(e),
    isStepUpRequired: () => false,
    apiFetch: vi.fn(),
    fetchFile: vi.fn(),
    uploadFiles: vi.fn(),
  };
});

// Install a scoped DOM with `oninput`/`onchange` before loading react-dom/client so React tracks form events on FakeDomNode.
const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { PostSealExpenseCard } = await import('../src/components/sign/post-seal-expense-card.tsx');

const valueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;

describe('PostSealExpenseCard PIT form (#13153)', () => {
  it('calculates from the accountant input in the mounted card', async () => {
    const dom = createScopedDomHarness();
    const container = dom.installScopedDom();
    const previousLocale = activeLocale();
    setActiveLocale('vi');
    const find = (testId: string) => container.querySelector(`[data-testid="${testId}"]`);
    const type = async (testId: string, value: string) => {
      const node = find(testId);
      expect(node, testId).not.toBeNull();
      await act(async () => {
        if (node!.tagName === 'INPUT' && node!.type === '') node!.type = 'text';
        node!.focus();
        valueSetter.call(node, value);
        node!.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
      });
    };
    const select = async (testId: string, value: string) => {
      const node = find(testId);
      expect(node, testId).not.toBeNull();
      await act(async () => {
        for (const option of node!.querySelectorAll('option')) option.selected = option.value === value;
        node!.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
      });
    };
    const digits = (testId: string) => find(testId)?.textContent?.replace(/\D/g, '') ?? null;
    try {
      const root = createRoot(container as unknown as HTMLElement);
      dom.setMountedRoot(root);
      await act(async () => {
        root.render(
          <QueryClientProvider client={testState.qc}>
            <I18nProvider>
              <PostSealExpenseCard
                slug="acme"
                envelope={{
                  id: '01900000-0000-7000-8000-000000000304',
                  title: 'Hợp đồng cộng tác viên',
                  createdAt: '2026-12-26T00:00:00.000Z',
                }}
                obligation={null}
                kycItems={[]}
                vendorName="Nguyễn Minh Anh"
                vendorTaxCode={null}
                contractAmount="8000000"
                contractCurrency="VND"
                depositDueDays={null}
                persistedExpenseBillRefId={null}
                canEdit
                disabled={false}
                aiDraft={null}
                vyPending={false}
                onRequestVyDraft={vi.fn()}
              />
            </I18nProvider>
          </QueryClientProvider>,
        );
      });
      expect(find('post-seal-expense-pit-review-badge')).not.toBeNull();
      expect(find('post-seal-expense-pit-payout-amount')).toBeNull();

      await select('post-seal-expense-pit-classification', 'resident_service');
      await type('post-seal-expense-pit-payout-date', '2026-12-26');
      await type('post-seal-expense-pit-payout-amount', '4.000.000');
      expect(digits('post-seal-expense-pit-withholding')).toBe('0');
      expect(digits('post-seal-expense-pit-net')).toBe('4000000');

      await select('post-seal-expense-pit-election', 'individual_request');
      expect(digits('post-seal-expense-pit-withholding')).toBe('400000');

      await select('post-seal-expense-pit-election', 'none');
      await type('post-seal-expense-pit-payout-amount', '5.000.000');
      expect(digits('post-seal-expense-pit-withholding')).toBe('500000');
      expect(digits('post-seal-expense-pit-net')).toBe('4500000');
      expect(find('post-seal-expense-entry-hint')?.textContent).toContain('3335');

      await select('post-seal-expense-pit-classification', 'individual_business');
      expect(find('post-seal-expense-pit-net')).toBeNull();
      expect(find('post-seal-expense-entry-hint')?.textContent).not.toContain('3335');
    } finally {
      await dom.teardownScopedDom();
      setActiveLocale(previousLocale);
    }
  });
});
