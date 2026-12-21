// SPDX-License-Identifier: AGPL-3.0-only
// The offer to turn on two-factor before the first approval needs it (#3599), rendered on the server from a seeded cache: one sentence on why and a button that opens the
// setup in a dialog, shown only to someone who may approve and has no verified factor yet; the step-up dialog stays closed (and out of the page) until it is asked for.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { catalog } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const stepUpState = vi.hoisted(() => ({
  finalFocus: undefined as unknown,
  listFactors: vi.fn(),
  verifySecondFactor: vi.fn(),
}));

vi.mock('../src/lib/api.ts', () => ({
  orpc: {},
  client: {},
  queryClient: {},
  apiFetch: () => Promise.reject(new Error('not fetched')),
  errorMessage: (e: unknown) => String(e),
}));
vi.mock('../src/lib/auth.ts', () => ({
  auth: () => ({ mfa: { listFactors: stepUpState.listFactors } }),
  authErrorText: (e: unknown) => String(e),
  authFailure: (e: unknown) => e,
  oauthSignInConfig: () => null,
  redirectOauthMfa: () => Promise.reject(new Error('not called')),
  verifySecondFactor: stepUpState.verifySecondFactor,
}));
vi.mock('@ludy/ui/components/dialog', async () => {
  const { createElement: h } = await import('react');
  return {
    Dialog: ({ open, children }: { open?: boolean; children?: ReactNode }) => (open ? h('div', { 'data-mock-dialog': 'open' }, children) : null),
    DialogContent: ({ finalFocus, children }: { finalFocus?: unknown; children?: ReactNode }) => {
      stepUpState.finalFocus = finalFocus;
      return h('div', { role: 'dialog' }, children);
    },
    DialogHeader: ({ children }: { children?: ReactNode }) => h('div', null, children),
    DialogFooter: ({ children }: { children?: ReactNode }) => h('div', null, children),
    DialogTitle: ({ children }: { children?: ReactNode }) => h('h2', null, children),
    DialogDescription: ({ children }: { children?: ReactNode }) => h('p', null, children),
    DialogClose: ({ children }: { children?: ReactNode }) => h('button', { type: 'button' }, children),
    DialogTrigger: ({ children }: { children?: ReactNode }) => h('button', { type: 'button' }, children),
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { StepUpDialog, TwoFactorOffer } = await import('../src/components/two-factor.tsx');

const FACTOR = { id: 'f1', factor_type: 'totp', status: 'verified' };
function offer(show: boolean, factors: unknown, locale: 'vi' | 'en' = 'vi'): string {
  const qc = new QueryClient();
  if (factors !== undefined) qc.setQueryData(['auth', 'factors'], factors);
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <IntlProvider locale={locale} messages={catalog(locale)}>
        <TwoFactorOffer show={show} />
      </IntlProvider>
    </QueryClientProvider>,
  );
}

describe('TwoFactorOffer', () => {
  beforeEach(() => {
    try {
      window.sessionStorage.clear();
    } catch {
      // The server render has no window.
    }
  });

  it('offers it, with the reason and a button to set it up, to someone with no verified factor who may approve', () => {
    const html = offer(true, { totp: [], all: [] });
    expect(html).toContain('data-testid="two-factor-offer"');
    expect(html).toContain('Bật xác thực hai lớp trước khi duyệt');
    expect(html).toContain('Duyệt và ghi sổ cần mã xác thực hai lớp');
    expect(html).toContain('>Thiết lập</button>');
    expect(html).toContain('>Để sau</button>');
    // The setup is in a dialog that is not open: no QR code, no code field in the page.
    expect(html).not.toContain('<img');
    expect(html).not.toContain('autocomplete="one-time-code"');
  });

  it('says the same in English', () => {
    const html = offer(true, { totp: [], all: [] }, 'en');
    expect(html).toContain('Turn on two-factor before you approve');
    expect(html).toContain('>Set up</button>');
    expect(html).toContain('>Later</button>');
  });

  it('shows nothing to someone who may not approve, who has a verified factor, or while the factors are not read', () => {
    expect(offer(false, { totp: [], all: [] })).toBe('');
    expect(offer(true, { totp: [FACTOR], all: [FACTOR] })).toBe('');
    expect(offer(true, undefined)).toBe('');
  });
});

describe('StepUpDialog', () => {
  const dom = createScopedDomHarness();

  beforeEach(() => {
    stepUpState.finalFocus = undefined;
    stepUpState.listFactors.mockReset();
    stepUpState.verifySecondFactor.mockReset();
    dom.installScopedDom();
    (globalThis.document as unknown as Record<string, unknown>).oninput = null;
    (globalThis.document as unknown as Record<string, unknown>).onchange = null;
  });

  afterEach(async () => {
    await dom.teardownScopedDom();
  });

  it('is not in the page until a step-up is asked for, so the proposal does not move', () => {
    const qc = new QueryClient();
    qc.setQueryData(['auth', 'factors'], { totp: [FACTOR], all: [FACTOR] });
    const html = renderToStaticMarkup(
      <QueryClientProvider client={qc}>
        <IntlProvider locale="vi" messages={catalog('vi')}>
          <StepUpDialog open={false} action="duyệt và ghi sổ chứng từ này" onVerified={() => undefined} onCancel={() => undefined} />
        </IntlProvider>
      </QueryClientProvider>,
    );
    expect(html).toBe('');
  });

  it('blocks stale verification callbacks on programmatic close and forwards false from returnFocus to DialogContent.finalFocus (#10782)', async () => {
    let resolveVerify: ((value: { error: null }) => void) | null = null;
    stepUpState.listFactors.mockResolvedValue({ data: { totp: [FACTOR], all: [FACTOR] }, error: null });
    stepUpState.verifySecondFactor.mockImplementation(
      () =>
        new Promise<{ error: null }>((resolve) => {
          resolveVerify = resolve;
        }),
    );

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    qc.setQueryData(['auth', 'factors'], { totp: [FACTOR], all: [FACTOR] });
    const onVerified = vi.fn();
    const triggerEl = document.createElement('button') as unknown as HTMLElement;
    let focusTarget: HTMLElement | boolean | null = false;

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(
        <QueryClientProvider client={qc}>
          <IntlProvider locale="vi" messages={catalog('vi')}>
            <StepUpDialog
              open
              action="quét VietQR"
              onVerified={onVerified}
              onCancel={() => undefined}
              returnFocus={() => focusTarget}
            />
          </IntlProvider>
        </QueryClientProvider>,
      );
    });

    // finalFocus forwards false cleanly, returns HTMLElement when provided, and defaults null to true.
    expect(typeof stepUpState.finalFocus).toBe('function');
    const finalFocusFn = stepUpState.finalFocus as () => unknown;
    expect(finalFocusFn()).toBe(false);
    focusTarget = triggerEl;
    expect(finalFocusFn()).toBe(triggerEl);
    focusTarget = null;
    expect(finalFocusFn()).toBe(true);

    // Submit the MFA form while verifySecondFactor stays pending.
    const rootNode = container as unknown as FakeDomNode;
    const form = rootNode.querySelector('form') as FakeDomNode | null;
    expect(form).not.toBeNull();
    await act(async () => {
      form!.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(resolveVerify).not.toBeNull();

    // Programmatically close the dialog (open: true -> false) before verification completes.
    await act(async () => {
      root.render(
        <QueryClientProvider client={qc}>
          <IntlProvider locale="vi" messages={catalog('vi')}>
            <StepUpDialog
              open={false}
              action="quét VietQR"
              onVerified={onVerified}
              onCancel={() => undefined}
              returnFocus={() => false}
            />
          </IntlProvider>
        </QueryClientProvider>,
      );
    });

    // Late resolution from the closed attempt must NOT invoke onVerified.
    await act(async () => {
      resolveVerify?.({ error: null });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(onVerified).not.toHaveBeenCalled();

    await act(async () => {
      root.unmount();
    });
  });
});
