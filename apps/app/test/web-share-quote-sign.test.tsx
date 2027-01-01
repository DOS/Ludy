// SPDX-License-Identifier: AGPL-3.0-only
// Component tests for native Web Share actions on Quote send (NewLink) and eSign cover sheet
// (SignEnvelopeCoverSheetDialog), verifying visibility, payload validation, touch targets,
// accessibility labels, and shared/copied/cancelled/failed outcomes (#14256).
import { act, type ReactNode } from 'react';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Quote, QuoteLinkCreated } from '@ludy/kernel-contract';
import type {
  CoverSheetEnvelopeLike,
  CoverSheetSignerLike,
} from '../src/features/sign/envelope-cover-sheet.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const toastMock = vi.hoisted(() => vi.fn());

vi.mock('../src/lib/toast.ts', () => ({ toast: toastMock }));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  const queryClient = new QC({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') return () => ({ queryKey: path, queryFn: () => Promise.reject(new Error('not fetched')) });
        if (prop === 'mutationOptions') return () => ({ mutationFn: () => Promise.resolve({}) });
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    client: node(['client']),
    queryClient,
    errorMessage: (e: unknown) => String(e),
  };
});

vi.mock('@ludy/ui/components/dialog', async () => {
  const { createElement: h } = await import('react');
  type Props = Record<string, unknown> & { children?: ReactNode };
  const pass =
    (tag: string) =>
    ({ children, ...rest }: Props) =>
      h(tag, rest, children);
  return {
    Dialog: ({ open, children }: { open?: boolean; children?: ReactNode }) =>
      open ? h('div', null, children) : null,
    DialogContent: ({
      children,
      closeLabel: _closeLabel,
      finalFocus: _finalFocus,
      ...rest
    }: Props) => h('div', { role: 'dialog', ...rest }, children),
    DialogHeader: pass('div'),
    DialogTitle: pass('h2'),
    DialogDescription: pass('p'),
    DialogFooter: pass('div'),
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { I18nProvider } = await import('../src/i18n/provider.tsx');
const { NewLink } = await import('../src/components/quote-send.tsx');
const { SignEnvelopeCoverSheetDialog } = await import(
  '../src/components/sign/SignEnvelopeCoverSheetDialog.tsx'
);

const ORIGIN = 'https://app.example.com';
const VALID_SEALED_SHA = 'a'.repeat(64);
const INTERNAL_ENV_ID = '01900000-0000-7000-8000-000000009999';
const SIGNER_EMAIL = 'signer@example.com';

const sampleQuote = {
  id: '01900000-0000-7000-8000-000000000101',
  number: 'BG-2026-0001',
  revision: 1,
  total: '3300000',
  currency: 'VND',
  validUntil: '2026-12-31',
  status: 'sent',
  version: 2,
} as unknown as Quote;

const sampleQuoteLink = {
  path: '/-/q/public-sample-link',
  linkId: 'link-1',
  expiresAt: '2026-12-31T00:00:00.000Z',
} as unknown as QuoteLinkCreated;

const sampleEnvelope: CoverSheetEnvelopeLike = {
  id: INTERNAL_ENV_ID,
  title: 'Hop dong dich vu 2026',
  status: 'completed',
  sourceKind: 'general',
  routingMode: 'sequential',
  sealStatus: 'sealed',
  certificateCode: 'CS-1425-6000-ABCD',
  sealedSha256: VALID_SEALED_SHA,
  completedAt: '2026-12-20T03:00:00.000Z',
};

const sampleSigners: readonly CoverSheetSignerLike[] = [
  {
    id: 'signer-1',
    name: 'Nguyen Van A',
    roleLabel: `Director (${SIGNER_EMAIL})`,
    signerRole: 'signer',
    routingOrder: 1,
    status: 'signed',
    signedAt: '2026-12-20T02:55:00.000Z',
  },
];

interface SavedProp {
  had: boolean;
  descriptor: PropertyDescriptor | undefined;
}

function abortError(): Error {
  const err = new Error('Share cancelled');
  err.name = 'AbortError';
  return err;
}

function clickNode(node: FakeDomNode): void {
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

async function flushReact(): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 10; i += 1) {
      await Promise.resolve();
    }
  });
}

function wrap(locale: 'vi' | 'en', node: ReactNode): ReactNode {
  return (
    <I18nProvider>
      <IntlProvider locale={locale} messages={catalog(locale)}>
        {node}
      </IntlProvider>
    </I18nProvider>
  );
}

describe('Native Web Share on Quote send and eSign cover sheet (#14256)', () => {
  const domHarness = createScopedDomHarness();
  const savedProps = new Map<string, SavedProp>();

  const setGlobalProp = (key: string, value: unknown) => {
    if (!savedProps.has(key)) {
      savedProps.set(key, {
        had: Object.prototype.hasOwnProperty.call(globalThis, key),
        descriptor: Object.getOwnPropertyDescriptor(globalThis, key),
      });
    }
    Object.defineProperty(globalThis, key, {
      value,
      configurable: true,
      writable: true,
    });
  };

  const configureBrowserEnv = (opts: {
    isSecureContext: boolean;
    share?: ((data: ShareData) => Promise<void>) | undefined;
    canShare?: ((data?: ShareData) => boolean) | undefined;
    writeText?: ((text: string) => Promise<void>) | undefined;
  }) => {
    setGlobalProp('isSecureContext', opts.isSecureContext);
    setGlobalProp('location', { origin: ORIGIN, href: `${ORIGIN}/` });
    const nav: Record<string, unknown> = {};
    if (opts.share !== undefined) nav.share = opts.share;
    if (opts.canShare !== undefined) nav.canShare = opts.canShare;
    if (opts.writeText !== undefined) nav.clipboard = { writeText: opts.writeText };
    setGlobalProp('navigator', nav);
  };

  const mount = async (node: ReactNode): Promise<FakeDomNode> => {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    await act(async () => {
      root.render(node);
    });
    return container;
  };

  beforeEach(() => {
    toastMock.mockReset();
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
    for (const [key, saved] of savedProps) {
      if (saved.had && saved.descriptor) {
        Object.defineProperty(globalThis, key, saved.descriptor);
      } else {
        delete (globalThis as Record<string, unknown>)[key];
      }
    }
    savedProps.clear();
  });

  describe('Quote NewLink', () => {
    it('hides the native Share button when Web Share is unsupported or insecure while keeping copy buttons', async () => {
      configureBrowserEnv({ isSecureContext: false, share: vi.fn(async () => undefined) });
      const container = await mount(wrap('vi', <NewLink quote={sampleQuote} link={sampleQuoteLink} />));
      expect(container.querySelector('[data-testid="quote-new-link-native-share"]')).toBeNull();
      expect(container.textContent).toContain('Sao chép tin nhắn');
      expect(container.textContent).toContain('Sao chép liên kết');

      await domHarness.teardownScopedDom();
      configureBrowserEnv({ isSecureContext: true, share: vi.fn(async () => undefined), canShare: () => false });
      const deniedContainer = await mount(wrap('en', <NewLink quote={sampleQuote} link={sampleQuoteLink} />));
      expect(deniedContainer.querySelector('[data-testid="quote-new-link-native-share"]')).toBeNull();
      expect(deniedContainer.textContent).toContain('Copy the message');
      expect(deniedContainer.textContent).toContain('Copy the link');
    });

    it('shows the native Share button when supported with >= 44px target, accessible label, and handles shared', async () => {
      const share = vi.fn(async () => undefined);
      configureBrowserEnv({ isSecureContext: true, share, canShare: () => true });

      const container = await mount(wrap('vi', <NewLink quote={sampleQuote} link={sampleQuoteLink} />));
      const shareBtn = container.querySelector('[data-testid="quote-new-link-native-share"]');
      expect(shareBtn).not.toBeNull();
      expect(shareBtn?.className).toContain('max-md:min-h-11');
      expect(shareBtn?.textContent).toBe('Chia sẻ');
      expect(shareBtn?.getAttribute('aria-label')).toBe('Chia sẻ báo giá BG-2026-0001');

      await act(async () => {
        clickNode(shareBtn!);
      });
      await flushReact();

      expect(share).toHaveBeenCalledTimes(1);
      const quotePayload = (share.mock.calls as unknown[][])[0]?.[0] as Record<string, string>;
      expect(quotePayload.title).toBe('Báo giá BG-2026-0001');
      expect(quotePayload.url).toBe(`${ORIGIN}/-/q/public-sample-link`);
      expect(quotePayload.text).toContain('BG-2026-0001');
      expect(quotePayload.text).not.toContain(`${ORIGIN}/-/q/public-sample-link`);
      expect(toastMock).toHaveBeenCalledWith('Đã chia sẻ liên kết báo giá.');
      expect(container.querySelector('[data-testid="quote-new-link-share-status"]')?.textContent).toBe(
        'Đã chia sẻ liên kết báo giá.',
      );
      expect(container.textContent).toContain('Sao chép tin nhắn');
      expect(container.textContent).toContain('Sao chép liên kết');
    });

    it('uses fallback link label title when quote number is empty and falls back to clipboard (copied)', async () => {
      const share = vi.fn(async () => {
        throw new Error('NotAllowedError');
      });
      const writeText = vi.fn(async () => undefined);
      configureBrowserEnv({ isSecureContext: true, share, canShare: () => true, writeText });

      const unnumberedQuote = { ...sampleQuote, number: null } as unknown as Quote;
      const container = await mount(wrap('en', <NewLink quote={unnumberedQuote} link={sampleQuoteLink} />));
      const shareBtn = container.querySelector('[data-testid="quote-new-link-native-share"]');
      expect(shareBtn?.getAttribute('aria-label')).toBe('Share quote link');

      await act(async () => {
        clickNode(shareBtn!);
      });
      await flushReact();

      const unnumberedPayload = (share.mock.calls as unknown[][])[0]?.[0] as Record<string, string>;
      expect(unnumberedPayload.title).toBe('Quote link');
      expect(unnumberedPayload.url).toBe(`${ORIGIN}/-/q/public-sample-link`);
      expect(unnumberedPayload.text).not.toContain(`${ORIGIN}/-/q/public-sample-link`);
      expect(writeText).toHaveBeenCalledWith(`${ORIGIN}/-/q/public-sample-link`);
      expect(toastMock).toHaveBeenCalledWith('Copied');
      expect(container.querySelector('[data-testid="quote-new-link-share-status"]')?.textContent).toBe('Copied');
    });

    it('stays silent on AbortError (cancelled) without touching clipboard or emitting toast', async () => {
      const share = vi.fn(async () => {
        throw abortError();
      });
      const writeText = vi.fn(async () => undefined);
      configureBrowserEnv({ isSecureContext: true, share, canShare: () => true, writeText });

      const container = await mount(wrap('vi', <NewLink quote={sampleQuote} link={sampleQuoteLink} />));
      const shareBtn = container.querySelector('[data-testid="quote-new-link-native-share"]');

      await act(async () => {
        clickNode(shareBtn!);
      });
      await flushReact();

      expect(share).toHaveBeenCalledTimes(1);
      expect(writeText).not.toHaveBeenCalled();
      expect(toastMock).not.toHaveBeenCalled();
      expect(container.querySelector('[data-testid="quote-new-link-share-status"]')).toBeNull();
    });

    it('shows non-blocking error feedback when share and clipboard fallback both fail', async () => {
      const share = vi.fn(async () => {
        throw new Error('ShareError');
      });
      const writeText = vi.fn(async () => {
        throw new Error('ClipboardDenied');
      });
      configureBrowserEnv({ isSecureContext: true, share, canShare: () => true, writeText });

      const container = await mount(wrap('vi', <NewLink quote={sampleQuote} link={sampleQuoteLink} />));
      const shareBtn = container.querySelector('[data-testid="quote-new-link-native-share"]');

      await act(async () => {
        clickNode(shareBtn!);
      });
      await flushReact();

      expect(toastMock).toHaveBeenCalledWith('Không chia sẻ được liên kết báo giá.', 'error');
      expect(container.querySelector('[data-testid="quote-new-link-share-status"]')?.textContent).toBe(
        'Không chia sẻ được liên kết báo giá.',
      );
    });
  });

  describe('SignEnvelopeCoverSheetDialog', () => {
    it('hides the native Share button when unsupported or when only a relative verifyPath is available', async () => {
      configureBrowserEnv({ isSecureContext: false, share: vi.fn(async () => undefined) });
      const insecureContainer = await mount(
        wrap(
          'vi',
          <SignEnvelopeCoverSheetDialog
            open={true}
            onOpenChange={() => undefined}
            envelope={sampleEnvelope}
            signers={sampleSigners}
            origin={ORIGIN}
          />,
        ),
      );
      expect(insecureContainer.querySelector('[data-testid="sign-cover-sheet-copy-verify-btn"]')).not.toBeNull();
      expect(insecureContainer.querySelector('[data-testid="sign-cover-sheet-share-verify-btn"]')).toBeNull();

      await domHarness.teardownScopedDom();
      configureBrowserEnv({ isSecureContext: true, share: vi.fn(async () => undefined), canShare: () => true });
      const relativeOnlyContainer = await mount(
        wrap(
          'vi',
          <SignEnvelopeCoverSheetDialog
            open={true}
            onOpenChange={() => undefined}
            envelope={sampleEnvelope}
            signers={sampleSigners}
            origin={null}
          />,
        ),
      );
      expect(relativeOnlyContainer.querySelector('[data-testid="sign-cover-sheet-copy-verify-btn"]')).not.toBeNull();
      expect(relativeOnlyContainer.querySelector('[data-testid="sign-cover-sheet-share-verify-btn"]')).toBeNull();
    });

    it('shares only public verify targetUrl and envelope title with zero internal IDs or tokens', async () => {
      const share = vi.fn(async () => undefined);
      configureBrowserEnv({ isSecureContext: true, share, canShare: () => true });

      const container = await mount(
        wrap(
          'vi',
          <SignEnvelopeCoverSheetDialog
            open={true}
            onOpenChange={() => undefined}
            envelope={sampleEnvelope}
            signers={sampleSigners}
            origin={ORIGIN}
          />,
        ),
      );

      const shareBtn = container.querySelector('[data-testid="sign-cover-sheet-share-verify-btn"]');
      expect(shareBtn).not.toBeNull();
      expect(shareBtn?.className).toContain('min-h-11');
      expect(shareBtn?.textContent).toBe('Chia sẻ link đối chiếu');
      expect(shareBtn?.getAttribute('aria-label')).toBe('Chia sẻ link đối chiếu cho Hop dong dich vu 2026');

      await act(async () => {
        clickNode(shareBtn!);
      });
      await flushReact();

      expect(share).toHaveBeenCalledTimes(1);
      const sentPayload = (share.mock.calls as unknown[][])[0]?.[0] as Record<string, string>;
      expect(sentPayload).toEqual({
        title: 'Hop dong dich vu 2026',
        url: `${ORIGIN}/-/sign/verify#sha256=${VALID_SEALED_SHA}`,
      });
      expect(Object.keys(sentPayload).sort()).toEqual(['title', 'url']);
      expect(JSON.stringify(sentPayload)).not.toContain(INTERNAL_ENV_ID);
      expect(JSON.stringify(sentPayload)).not.toContain(SIGNER_EMAIL);
      expect(toastMock).toHaveBeenCalledWith('Đã chia sẻ liên kết đối chiếu SHA-256.', 'success');
    });

    it('handles copied fallback and silent cancelled outcomes cleanly', async () => {
      const shareCopied = vi.fn(async () => {
        throw new Error('NotAllowedError');
      });
      const writeText = vi.fn(async () => undefined);
      configureBrowserEnv({ isSecureContext: true, share: shareCopied, canShare: () => true, writeText });

      const container = await mount(
        wrap(
          'en',
          <SignEnvelopeCoverSheetDialog
            open={true}
            onOpenChange={() => undefined}
            envelope={sampleEnvelope}
            signers={sampleSigners}
            origin={ORIGIN}
          />,
        ),
      );
      const shareBtn = container.querySelector('[data-testid="sign-cover-sheet-share-verify-btn"]');

      await act(async () => {
        clickNode(shareBtn!);
      });
      await flushReact();

      expect(writeText).toHaveBeenCalledWith(`${ORIGIN}/-/sign/verify#sha256=${VALID_SEALED_SHA}`);
      expect(toastMock).toHaveBeenCalledWith('Copied SHA-256 verification link.', 'success');
      expect(container.querySelector('[data-testid="sign-cover-sheet-copy-verify-btn"]')?.textContent).toBe(
        'Verify link copied',
      );

      await domHarness.teardownScopedDom();
      toastMock.mockReset();
      const shareCancelled = vi.fn(async () => {
        throw abortError();
      });
      const writeTextAfterCancel = vi.fn(async () => undefined);
      configureBrowserEnv({
        isSecureContext: true,
        share: shareCancelled,
        canShare: () => true,
        writeText: writeTextAfterCancel,
      });

      const cancelContainer = await mount(
        wrap(
          'vi',
          <SignEnvelopeCoverSheetDialog
            open={true}
            onOpenChange={() => undefined}
            envelope={sampleEnvelope}
            signers={sampleSigners}
            origin={ORIGIN}
          />,
        ),
      );
      const cancelShareBtn = cancelContainer.querySelector('[data-testid="sign-cover-sheet-share-verify-btn"]');

      await act(async () => {
        clickNode(cancelShareBtn!);
      });
      await flushReact();

      expect(shareCancelled).toHaveBeenCalledTimes(1);
      expect(writeTextAfterCancel).not.toHaveBeenCalled();
      expect(toastMock).not.toHaveBeenCalled();
    });

    it('shows an error toast when share and clipboard fallback both fail', async () => {
      const share = vi.fn(async () => {
        throw new Error('ShareError');
      });
      const writeText = vi.fn(async () => {
        throw new Error('ClipboardDenied');
      });
      configureBrowserEnv({ isSecureContext: true, share, canShare: () => true, writeText });

      const container = await mount(
        wrap(
          'vi',
          <SignEnvelopeCoverSheetDialog
            open={true}
            onOpenChange={() => undefined}
            envelope={sampleEnvelope}
            signers={sampleSigners}
            origin={ORIGIN}
          />,
        ),
      );
      const shareBtn = container.querySelector('[data-testid="sign-cover-sheet-share-verify-btn"]');

      await act(async () => {
        clickNode(shareBtn!);
      });
      await flushReact();

      expect(toastMock).toHaveBeenCalledWith('Không chia sẻ được liên kết đối chiếu.', 'error');
    });

    it('guards against duplicate clicks while a native share promise is pending', async () => {
      let resolveShare: (() => void) | undefined;
      const share = vi.fn(
        () =>
          new Promise<void>((resolve) => {
            resolveShare = resolve;
          }),
      );
      configureBrowserEnv({ isSecureContext: true, share, canShare: () => true });

      const container = await mount(
        wrap(
          'vi',
          <SignEnvelopeCoverSheetDialog
            open={true}
            onOpenChange={() => undefined}
            envelope={sampleEnvelope}
            signers={sampleSigners}
            origin={ORIGIN}
          />,
        ),
      );
      const shareBtn = container.querySelector('[data-testid="sign-cover-sheet-share-verify-btn"]');

      await act(async () => {
        clickNode(shareBtn!);
        clickNode(shareBtn!);
      });
      expect(share).toHaveBeenCalledTimes(1);
      expect(shareBtn?.getAttribute('aria-busy')).toBe('true');

      await act(async () => {
        resolveShare?.();
      });
      await flushReact();
      expect(shareBtn?.getAttribute('aria-busy')).toBe('false');
    });
  });
});
