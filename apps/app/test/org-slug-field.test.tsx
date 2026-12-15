// SPDX-License-Identifier: AGPL-3.0-only
// OrgSlugField 1-step owner confirmation UI (issue #8971, owner decision JOY 2026-12-15):
// no nested confirmation boxes, no StepUpPrompt / MFA warning, live URL preview, inline error feedback,
// and automatic redirect to /<newSlug>/settings on success.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { catalog } from '../src/i18n/runtime.ts';
import { createScopedDomHarness, FakeDomNode } from './fake-dom.ts';

const state = vi.hoisted(() => ({
  renameSlug: vi.fn<(input: { slug: string }) => Promise<{ orgId: string; slug: string }>>(),
  navigate: vi.fn<(opts: { to: string; params: { slug: string }; replace?: boolean }) => Promise<void>>(),
  invalidateQueries: vi.fn<(opts?: { queryKey?: unknown }) => Promise<void>>(),
  toast: vi.fn<(message: string) => void>(),
}));

vi.mock('../src/lib/api.ts', () => ({
  orpc: {
    org: {
      renameSlug: {
        mutationOptions: (opts?: Record<string, unknown>) => ({
          mutationFn: (input: { slug: string }) => state.renameSlug(input),
          ...opts,
        }),
      },
      get: { key: () => ['org', 'get'] },
    },
    me: {
      get: { key: () => ['me', 'get'] },
    },
  },
  queryClient: {
    invalidateQueries: (opts?: { queryKey?: unknown }) => state.invalidateQueries(opts),
  },
  errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
  isStepUpRequired: () => false,
}));

vi.mock('../src/lib/toast.ts', () => ({
  toast: (message: string) => state.toast(message),
}));

vi.mock('../src/components/two-factor.tsx', () => ({
  StepUpPrompt: () => <div data-testid="step-up-sentinel">STEP_UP</div>,
}));

vi.mock('../src/components/tax-lookup-card.tsx', () => ({
  TaxCodeFieldRow: () => null,
  TaxLookupButton: () => null,
  TaxLookupCard: () => null,
  usePartyTaxLookup: () => ({ canLookup: false, isPending: false, lookUpNow: () => undefined }),
}));

vi.mock('@tanstack/react-router', () => ({
  useNavigate: () => state.navigate,
}));

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { OrgSlugField } = await import('../src/routes/settings/fields.tsx');

const valueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;

function typeInput(node: FakeDomNode, nextValue: string): void {
  if (node.tagName === 'INPUT' && node.type === '') node.type = 'text';
  valueSetter.call(node, nextValue);
  node.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
}

function clickNode(node: FakeDomNode): void {
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

async function flush(): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 8; i += 1) await Promise.resolve();
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  });
}

describe('OrgSlugField 1-step owner confirmation UI (#8971)', () => {
  const domHarness = createScopedDomHarness();

  beforeEach(() => {
    state.renameSlug.mockReset();
    state.navigate.mockReset();
    state.navigate.mockResolvedValue(undefined);
    state.invalidateQueries.mockReset();
    state.invalidateQueries.mockResolvedValue(undefined);
    state.toast.mockReset();
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
  });

  async function mountField(slug: string, locale: 'vi' | 'en' = 'vi'): Promise<FakeDomNode> {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    const qc = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
    await act(async () => {
      root.render(
        <QueryClientProvider client={qc}>
          <IntlProvider locale={locale} timeZone="Asia/Ho_Chi_Minh" messages={catalog(locale)}>
            <dl>
              <OrgSlugField slug={slug} />
            </dl>
          </IntlProvider>
        </QueryClientProvider>,
      );
    });
    return container;
  }

  it('opens a single clean confirmation form with live URL preview and no nested boxes or MFA notice', async () => {
    for (const locale of ['vi', 'en'] as const) {
      const container = await mountField('acme', locale);
      expect(container.querySelector('[data-testid="org-slug-value"]')?.textContent).toBe('acme');
      const editBtn = container.querySelector('[data-testid="org-slug-edit"]');
      expect(editBtn).not.toBeNull();
      expect(String(editBtn?.getAttribute('class') ?? '')).toMatch(/\bmin-h-11\b/);

      await act(async () => {
        clickNode(editBtn!);
      });

      expect(container.querySelector('[data-testid="org-slug-input"]')).not.toBeNull();
      expect(container.querySelector('[data-testid="org-slug-confirm"]')).not.toBeNull();
      expect(container.querySelector('[data-testid="org-slug-continue"]')).toBeNull();
      expect(container.querySelector('[role="alertdialog"]')).toBeNull();
      expect(container.querySelector('[data-testid="step-up-sentinel"]')).toBeNull();
      expect(container.textContent).not.toMatch(/MFA|xác thực hai lớp|two-factor/i);
      expect(container.querySelector('[data-testid="org-slug-preview"]')?.textContent).toContain('https://app.ludy.vn/acme');

      await domHarness.teardownScopedDom();
    }
  });

  it('updates live URL preview, submits in 1 step, navigates to /<newSlug>/settings, and invalidates queries', async () => {
    state.renameSlug.mockResolvedValue({ orgId: 'org-1', slug: 'dos-vn' });
    const container = await mountField('acme', 'vi');

    await act(async () => {
      clickNode(container.querySelector('[data-testid="org-slug-edit"]')!);
    });

    const input = container.querySelector('[data-testid="org-slug-input"]')!;
    const form = container.querySelector('form')!;

    await act(async () => {
      typeInput(input, '  DOS-VN  ');
    });

    expect(container.querySelector('[data-testid="org-slug-preview"]')?.textContent).toContain('https://app.ludy.vn/dos-vn');

    await act(async () => {
      form.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
    });
    await flush();

    expect(state.renameSlug).toHaveBeenCalledTimes(1);
    expect(state.renameSlug).toHaveBeenCalledWith({ slug: 'dos-vn' });
    expect(state.navigate).toHaveBeenCalledWith({ to: '/$slug/settings', params: { slug: 'dos-vn' }, replace: true });
    expect(state.invalidateQueries).toHaveBeenCalledWith({ queryKey: ['me', 'get'] });
    expect(state.invalidateQueries).toHaveBeenCalledWith({ queryKey: ['org', 'get'] });
    expect(state.toast).toHaveBeenCalledWith('Đã đổi đường dẫn tổ chức thành dos-vn');
  });

  it('shows inline error feedback when the server rejects the rename without rendering StepUpPrompt', async () => {
    state.renameSlug.mockRejectedValue(new Error('Đường dẫn tổ chức này đã được sử dụng, hãy chọn tên khác'));
    const container = await mountField('acme', 'vi');

    await act(async () => {
      clickNode(container.querySelector('[data-testid="org-slug-edit"]')!);
    });

    const input = container.querySelector('[data-testid="org-slug-input"]')!;
    const form = container.querySelector('form')!;

    await act(async () => {
      typeInput(input, 'taken-slug');
    });
    await act(async () => {
      form.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
    });
    await flush();

    expect(container.textContent).toContain('Đường dẫn tổ chức này đã được sử dụng, hãy chọn tên khác');
    expect(container.querySelector('[data-testid="step-up-sentinel"]')).toBeNull();
    expect(state.navigate).not.toHaveBeenCalled();
  });
});
