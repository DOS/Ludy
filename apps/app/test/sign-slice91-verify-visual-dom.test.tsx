// SPDX-License-Identifier: AGPL-3.0-only
// Mounted DOM tests for eSign Slice 91 (#8968):
//   - Empty-on-mount polite live region
//   - Copy Verification Receipt busy aria-disabled focus retention & double-click guard
//   - Print Proof and Reset flow announcements
//   - Cross-org slug switch resets workspace SignVerifyPage state cleanly
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { IntlProvider } from 'use-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { catalog } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const testState = vi.hoisted(() => ({
  qc: null as unknown as QueryClient,
  copyTextToClipboard: vi.fn(async () => true),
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
    getCurrentOrg: () => 'org-alpha',
    errorMessage: (e: unknown) => String(e),
    isStepUpRequired: () => false,
  };
});

vi.mock('../src/lib/sign-hash.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/sign-hash.ts')>();
  return {
    ...actual,
    copyTextToClipboard: testState.copyTextToClipboard,
  };
});

const { SignVerifyProofCard } = await import('../src/components/sign/sign-verify-proof-card.tsx');
const { SignVerifyPage } = await import('../src/routes/sign-verify.tsx');

const HASH_A = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const HASH_B = '0123456789abcdefdeadbeef89abcdef0123456789abcdef0123456789abcdef';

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

describe('SignVerifyProofCard and SignVerifyPage mounted DOM behavior (Slice 91, #8968)', () => {
  const domHarness = createScopedDomHarness();

  afterEach(async () => {
    testState.copyTextToClipboard.mockReset();
    testState.copyTextToClipboard.mockResolvedValue(true);
    await domHarness.teardownScopedDom();
  });

  it('keeps focus on copy button via aria-disabled, prevents double-fire, announces live status, and prints/resets cleanly', async () => {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    let resolveCopy: ((ok: boolean) => void) | null = null;
    testState.copyTextToClipboard.mockImplementation(
      () =>
        new Promise<boolean>((resolve) => {
          resolveCopy = resolve;
        }),
    );

    const onReset = vi.fn();
    const onPrint = vi.fn();

    const renderCard = (scopeKey: string) => (
      <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
        <SignVerifyProofCard
          scopeKey={scopeKey}
          steps={{ pickPdf: 'done', computeHash: 'done', matchCertificate: 'error' }}
          fileName="hop-dong-sua.pdf"
          computedSha256={HASH_B}
          certificateCode="CS-8968-ABCD-EF01"
          verdict={{
            matched: false,
            title: 'Hợp đồng dịch vụ',
            certificateCode: 'CS-8968-ABCD-EF01',
            expectedSha256: HASH_A,
            signerCount: 2,
          }}
          verifiedAt="2026-12-15T10:00:00.000Z"
          onReset={onReset}
          onPrint={onPrint}
        />
      </IntlProvider>
    );

    await act(async () => {
      root.render(renderCard('org-alpha'));
    });

    // Live region must be empty on initial mount.
    const liveRegion = findByTestId(container, 'verify-proof-live-region');
    expect(liveRegion).not.toBeNull();
    expect(textOf(liveRegion)).toBe('');

    // Block 2 (index 2) is the first mismatching block.
    expect(findByTestId(container, 'verify-sha-block-0')?.getAttribute('data-matched')).toBe('true');
    expect(findByTestId(container, 'verify-sha-block-2')?.getAttribute('data-matched')).toBe('false');
    expect(findByTestId(container, 'verify-first-mismatch-badge')).not.toBeNull();

    const copyBtn = findByTestId(container, 'verify-copy-proof-btn');
    expect(copyBtn).not.toBeNull();
    copyBtn?.focus();
    expect(globalThis.document.activeElement).toBe(copyBtn);

    // Two rapid synchronous clicks must only trigger one clipboard write and keep focus via aria-disabled.
    await act(async () => {
      clickNode(copyBtn);
      clickNode(copyBtn);
    });

    expect(testState.copyTextToClipboard).toHaveBeenCalledTimes(1);
    expect(copyBtn?.getAttribute('aria-disabled')).toBe('true');
    expect(copyBtn?.getAttribute('disabled')).toBeNull();
    expect(globalThis.document.activeElement).toBe(copyBtn);

    await act(async () => {
      resolveCopy?.(true);
      await Promise.resolve();
    });

    expect(copyBtn?.getAttribute('aria-disabled')).toBeNull();
    expect(textOf(findByTestId(container, 'verify-proof-live-region'))).toContain('Đã sao chép');

    // Print button triggers onPrint cleanly.
    const printBtn = findByTestId(container, 'verify-print-proof-btn');
    await act(async () => {
      clickNode(printBtn);
    });
    expect(onPrint).toHaveBeenCalledTimes(1);

    // Reset button calls onReset and announces reset in live region.
    const resetBtn = findByTestId(container, 'verify-reset-btn');
    await act(async () => {
      clickNode(resetBtn);
    });
    expect(onReset).toHaveBeenCalledTimes(1);
    expect(textOf(findByTestId(container, 'verify-proof-live-region'))).toContain('Đã đặt lại');

    // Switching scopeKey resets live region and copied state cleanly.
    await act(async () => {
      root.render(renderCard('org-beta'));
    });
    expect(textOf(findByTestId(container, 'verify-proof-live-region'))).toBe('');
  });

  it('resets workspace SignVerifyPage certificateCode and partner note card cleanly on cross-org slug switch', async () => {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    const qc = testState.qc ?? new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const renderPage = (orgSlug: string) => (
      <QueryClientProvider client={qc}>
        <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
          <SignVerifyPage orgSlug={orgSlug} />
        </IntlProvider>
      </QueryClientProvider>
    );

    await act(async () => {
      root.render(renderPage('org-alpha'));
    });

    const certInput = findByTestId(container, 'verify-cert-code-input');
    expect(certInput).not.toBeNull();

    // Enter a valid certificate code in org-alpha; partner note card mounts.
    await act(async () => {
      if (certInput) {
        (certInput as unknown as { value: string }).value = 'CS-8968-ABCD-EF01';
        certInput.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
        certInput.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
      }
    });

    // Switch to org-beta; certificateCode and partner note card must reset cleanly.
    await act(async () => {
      root.render(renderPage('org-beta'));
    });

    const certInputAfter = findByTestId(container, 'verify-cert-code-input');
    expect((certInputAfter as unknown as { value?: string } | null)?.value ?? '').toBe('');
    expect(findByTestId(container, 'verify-partner-note-card')).toBeNull();
  });
});
