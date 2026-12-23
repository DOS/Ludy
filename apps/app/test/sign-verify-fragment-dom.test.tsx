// SPDX-License-Identifier: AGPL-3.0-only
// Mounted DOM tests for Wave 39E (Slice 116, #12010): /-/sign/verify #sha256= pre-fill banner,
// local PDF SHA-256 comparison (Khớp hoàn toàn / Không khớp), clear/reset, hashchange updates,
// and security invariant that an unauthenticated URL fragment never produces an authoritative verdict/proof card.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { IntlProvider } from 'use-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { catalog } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const HASH_MATCH = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const HASH_OTHER = 'fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210';

const testState = vi.hoisted(() => ({
  qc: null as unknown as QueryClient,
  nextFileHash: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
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
  };
});

vi.mock('../src/lib/sign-hash.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/sign-hash.ts')>();
  return {
    ...actual,
    hashFileSha256: vi.fn(async () => testState.nextFileHash),
  };
});

const { SignPublicVerifyPage } = await import('../src/routes/sign-verify.tsx');

function walkNodes(root: FakeDomNode, predicate: (node: FakeDomNode) => boolean): FakeDomNode[] {
  const matches: FakeDomNode[] = [];
  const visit = (node: FakeDomNode) => {
    if (predicate(node)) matches.push(node);
    for (const child of node.childNodes) visit(child);
  };
  visit(root);
  return matches;
}

function findByTestId(root: FakeDomNode, testId: string): FakeDomNode | null {
  return walkNodes(root, (node) => node.getAttribute('data-testid') === testId)[0] ?? null;
}

function textOf(node: FakeDomNode | null): string {
  if (!node) return '';
  if (node.nodeType === 3) return node.nodeValue ?? '';
  return node.childNodes.map((child) => textOf(child)).join('');
}

function clickNode(node: FakeDomNode | null): void {
  node?.focus();
  node?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

describe('SignPublicVerifyPage #sha256= pre-fill mounted DOM behavior (#12010)', () => {
  const domHarness = createScopedDomHarness();

  afterEach(async () => {
    testState.nextFileHash = HASH_MATCH;
    await domHarness.teardownScopedDom();
  });

  function mountPublicVerify(initialHash: string) {
    const body = domHarness.installScopedDom();
    const hashListeners = new Set<() => void>();
    const locationObj = {
      pathname: '/-/sign/verify',
      search: '',
      hash: initialHash,
      origin: 'https://app.ludy.vn',
    };
    const replaceState = vi.fn((_state: unknown, _title: string, url: string) => {
      if (!url.includes('#')) {
        locationObj.hash = '';
      }
    });
    const win = globalThis.window as unknown as Record<string, unknown>;
    win.location = locationObj;
    win.history = { state: null, replaceState };
    const origAdd = win.addEventListener as ((type: string, fn: () => void) => void) | undefined;
    const origRemove = win.removeEventListener as ((type: string, fn: () => void) => void) | undefined;
    win.addEventListener = (type: string, fn: () => void) => {
      if (type === 'hashchange') hashListeners.add(fn);
      origAdd?.call(win, type, fn);
    };
    win.removeEventListener = (type: string, fn: () => void) => {
      if (type === 'hashchange') hashListeners.delete(fn);
      origRemove?.call(win, type, fn);
    };

    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    const qc = testState.qc ?? new QueryClient({ defaultOptions: { queries: { retry: false } } });
    return {
      container,
      locationObj,
      replaceState,
      triggerHashChange: (nextHash: string) => {
        locationObj.hash = nextHash;
        for (const listener of hashListeners) listener();
      },
      renderPage: async () => {
        await act(async () => {
          root.render(
            <QueryClientProvider client={qc}>
              <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
                <SignPublicVerifyPage />
              </IntlProvider>
            </QueryClientProvider>,
          );
        });
      },
    };
  }

  it('pre-fills #sha256=, scrubs hash, shows Khớp hoàn toàn / Không khớp, and never mints authoritative verdict/proof card from fragment alone', async () => {
    const env = mountPublicVerify(`#code=CS-1201-ABCD-EF01&sha256=${HASH_MATCH.toUpperCase()}`);
    await env.renderPage();

    // Fragment was parsed and scrubbed.
    expect(env.replaceState).toHaveBeenCalledWith(null, '', '/-/sign/verify');
    expect(env.locationObj.hash).toBe('');

    const qrBanner = findByTestId(env.container, 'verify-qr-sha256-banner');
    expect(qrBanner).not.toBeNull();
    expect(textOf(qrBanner)).toContain('Đang đối chiếu với mã SHA-256 từ mã QR: 0123456789ab...');
    expect(textOf(findByTestId(env.container, 'verify-qr-expected-sha256'))).toBe(HASH_MATCH);

    // Drop a matching PDF locally.
    const dropzone = findByTestId(env.container, 'verify-pdf-dropzone');
    expect(dropzone).not.toBeNull();
    testState.nextFileHash = HASH_MATCH;
    const samplePdf = new File([new Uint8Array([37, 80, 68, 70])], 'hop-dong.pdf', { type: 'application/pdf' });
    await act(async () => {
      dropzone?.dispatchEvent({
        type: 'drop',
        bubbles: true,
        cancelable: true,
        dataTransfer: { files: [samplePdf] },
      });
    });

    const matchBanner = findByTestId(env.container, 'verify-qr-comparison-banner');
    expect(matchBanner).not.toBeNull();
    expect(matchBanner?.getAttribute('data-qr-matched')).toBe('true');
    expect(textOf(matchBanner)).toContain('Khớp hoàn toàn');

    // Security invariant (P0): an unauthenticated URL fragment must NOT mint an authoritative verdict or proof card.
    expect(findByTestId(env.container, 'verify-verdict-banner')).toBeNull();
    expect(findByTestId(env.container, 'verify-proof-card')).toBeNull();

    // Drop a mismatched PDF locally.
    testState.nextFileHash = HASH_OTHER;
    await act(async () => {
      dropzone?.dispatchEvent({
        type: 'drop',
        bubbles: true,
        cancelable: true,
        dataTransfer: { files: [samplePdf] },
      });
    });

    const mismatchBanner = findByTestId(env.container, 'verify-qr-comparison-banner');
    expect(mismatchBanner).not.toBeNull();
    expect(mismatchBanner?.getAttribute('data-qr-matched')).toBe('false');
    expect(textOf(mismatchBanner)).toContain('Không khớp');

    // Clear QR hash button removes both QR banners.
    const clearBtn = findByTestId(env.container, 'verify-clear-qr-sha256-btn');
    expect(clearBtn).not.toBeNull();
    await act(async () => {
      clickNode(clearBtn);
    });
    expect(findByTestId(env.container, 'verify-qr-sha256-banner')).toBeNull();
    expect(findByTestId(env.container, 'verify-qr-comparison-banner')).toBeNull();
  });

  it('replaces or clears stale QR hash on same-tab hashchange', async () => {
    const env = mountPublicVerify(`#sha256=${HASH_MATCH}`);
    await env.renderPage();
    expect(textOf(findByTestId(env.container, 'verify-qr-expected-sha256'))).toBe(HASH_MATCH);

    // Navigate in same tab to a new #sha256= hash.
    await act(async () => {
      env.triggerHashChange(`#sha256=${HASH_OTHER}`);
    });
    expect(textOf(findByTestId(env.container, 'verify-qr-expected-sha256'))).toBe(HASH_OTHER);

    // Navigate in same tab to an empty hash clears stale QR hash.
    await act(async () => {
      env.triggerHashChange('');
    });
    expect(findByTestId(env.container, 'verify-qr-sha256-banner')).toBeNull();

    // Navigate back to a valid hash, then to a #code=-only link (no sha256) clears stale QR hash.
    await act(async () => {
      env.triggerHashChange(`#sha256=${HASH_MATCH}`);
    });
    expect(textOf(findByTestId(env.container, 'verify-qr-expected-sha256'))).toBe(HASH_MATCH);

    await act(async () => {
      env.triggerHashChange('#code=CS-9999-AAAA-BBBB');
    });
    expect(findByTestId(env.container, 'verify-qr-sha256-banner')).toBeNull();

    // Navigate to malformed XSS hash keeps QR banner absent.
    await act(async () => {
      env.triggerHashChange('#sha256=<script>alert(1)</script>');
    });
    expect(findByTestId(env.container, 'verify-qr-sha256-banner')).toBeNull();
  });
});
