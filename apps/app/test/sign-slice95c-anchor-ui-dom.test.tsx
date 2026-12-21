// SPDX-License-Identifier: AGPL-3.0-only
// Mounted DOM tests for eSign Wave 30C (Slice 95c, #9181, ADR-0069 Phase 1c):
//   - Empty-on-mount polite live region on SignVerifyAnchorBlock
//   - Copy full Anchor ID: aria-disabled focus retention, double-click guard, live announcement
//   - Plain-text Copy Verification Receipt includes anchor summary lines only when anchored
//   - scopeKey switch resets live region state cleanly
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { IntlProvider } from 'use-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { catalog } from '../src/i18n/runtime.ts';
import type { SignHashAnchorReceipt } from '../src/lib/sign-anchor-display.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const testState = vi.hoisted(() => ({
  copyTextToClipboard: vi.fn(async (_text: string) => true),
}));

vi.mock('../src/lib/sign-hash.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/sign-hash.ts')>();
  return {
    ...actual,
    copyTextToClipboard: testState.copyTextToClipboard,
  };
});

const { SignVerifyProofCard } = await import('../src/components/sign/sign-verify-proof-card.tsx');

const HASH_MATCH = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const FULL_TX_ID = '0x9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08';
const FULL_MERKLE_ROOT = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';

const ANCHORED_RECEIPT: SignHashAnchorReceipt = {
  providerId: 'opentimestamps',
  providerKind: 'opentimestamps',
  status: 'anchored',
  txId: FULL_TX_ID,
  blockRef: 'block-892410',
  merkleRoot: FULL_MERKLE_ROOT,
  anchoredAt: '2026-12-15T11:30:00.000Z',
  explorerUrl: 'https://opentimestamps.org/verify?tx=0x9f86d081',
};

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

describe('SignVerifyAnchorBlock & SignVerifyProofCard mounted DOM behavior (Slice 95c, #9181)', () => {
  const domHarness = createScopedDomHarness();

  afterEach(async () => {
    testState.copyTextToClipboard.mockReset();
    testState.copyTextToClipboard.mockResolvedValue(true);
    await domHarness.teardownScopedDom();
  });

  it('retains focus via aria-disabled on Copy Tx ID, prevents double-fire, announces politely, and resets on scopeKey change', async () => {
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

    const renderCard = (scopeKey: string) => (
      <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
        <SignVerifyProofCard
          scopeKey={scopeKey}
          steps={{ pickPdf: 'done', computeHash: 'done', matchCertificate: 'done' }}
          fileName="hop-dong-dich-vu.pdf"
          computedSha256={HASH_MATCH}
          certificateCode="CS-9181-ABCD-EF01"
          verdict={{
            matched: true,
            title: 'Hợp đồng dịch vụ 2026',
            certificateCode: 'CS-9181-ABCD-EF01',
            expectedSha256: HASH_MATCH,
            signerCount: 2,
          }}
          verifiedAt="2026-12-15T12:00:00.000Z"
          anchorReceipt={ANCHORED_RECEIPT}
          onReset={() => undefined}
        />
      </IntlProvider>
    );

    await act(async () => {
      root.render(renderCard('org-alpha'));
    });

    // Live region must be empty on initial mount.
    const anchorLiveRegion = findByTestId(container, 'verify-anchor-live-region');
    expect(anchorLiveRegion).not.toBeNull();
    expect(anchorLiveRegion?.getAttribute('role')).toBe('status');
    expect(anchorLiveRegion?.getAttribute('aria-live')).toBe('polite');
    expect(textOf(anchorLiveRegion)).toBe('');

    const copyTxBtn = findByTestId(container, 'verify-anchor-copy-tx-btn');
    expect(copyTxBtn).not.toBeNull();
    copyTxBtn?.focus();
    expect(globalThis.document.activeElement).toBe(copyTxBtn);

    // Two rapid synchronous clicks must trigger only one clipboard write of the FULL txId
    // while retaining focus via aria-disabled (never native disabled).
    await act(async () => {
      clickNode(copyTxBtn);
      clickNode(copyTxBtn);
    });

    expect(testState.copyTextToClipboard).toHaveBeenCalledTimes(1);
    expect(testState.copyTextToClipboard).toHaveBeenCalledWith(FULL_TX_ID);
    expect(copyTxBtn?.getAttribute('aria-disabled')).toBe('true');
    expect(copyTxBtn?.getAttribute('disabled')).toBeNull();
    expect(globalThis.document.activeElement).toBe(copyTxBtn);

    await act(async () => {
      resolveCopy?.(true);
      await Promise.resolve();
    });

    expect(copyTxBtn?.getAttribute('aria-disabled')).toBeNull();
    expect(textOf(findByTestId(container, 'verify-anchor-live-region'))).toContain('Đã sao chép');

    // Switching scopeKey resets the polite live region cleanly.
    await act(async () => {
      root.render(renderCard('org-beta'));
    });
    expect(textOf(findByTestId(container, 'verify-anchor-live-region'))).toBe('');
  });

  it('appends anchor proof summary lines to Copy Verification Receipt when anchored, and omits them when absent', async () => {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    const renderCard = (anchorReceipt?: SignHashAnchorReceipt | null) => (
      <IntlProvider locale="en" messages={catalog('en')} timeZone="Asia/Ho_Chi_Minh">
        <SignVerifyProofCard
          scopeKey="public"
          steps={{ pickPdf: 'done', computeHash: 'done', matchCertificate: 'done' }}
          fileName="service-contract.pdf"
          computedSha256={HASH_MATCH}
          certificateCode="CS-9181-ABCD-EF01"
          verdict={{
            matched: true,
            title: 'Service Contract 2026',
            certificateCode: 'CS-9181-ABCD-EF01',
            expectedSha256: HASH_MATCH,
          }}
          verifiedAt="2026-12-15T12:00:00.000Z"
          anchorReceipt={anchorReceipt}
          onReset={() => undefined}
        />
      </IntlProvider>
    );

    // 1. Anchored receipt present -> proof copy includes anchor lines + legal note.
    await act(async () => {
      root.render(renderCard(ANCHORED_RECEIPT));
    });

    await act(async () => {
      clickNode(findByTestId(container, 'verify-copy-proof-btn'));
    });

    expect(testState.copyTextToClipboard).toHaveBeenCalledTimes(1);
    const anchoredCopiedText = testState.copyTextToClipboard.mock.calls[0]?.[0] ?? '';
    expect(anchoredCopiedText).toContain('PDF INTEGRITY VERIFICATION RECEIPT');
    expect(anchoredCopiedText).toContain('Independent hash anchor: Anchored');
    expect(anchoredCopiedText).toContain(FULL_TX_ID);
    expect(anchoredCopiedText).toContain(FULL_MERKLE_ROOT);
    expect(anchoredCopiedText).toContain('https://opentimestamps.org/verify?tx=0x9f86d081');
    expect(anchoredCopiedText).toContain('never replaces licensed public CA digital signatures');

    // 2. No anchor receipt -> proof copy omits anchor lines completely.
    testState.copyTextToClipboard.mockClear();
    await act(async () => {
      root.render(renderCard(null));
    });

    expect(findByTestId(container, 'verify-hash-anchor-block')).toBeNull();

    await act(async () => {
      clickNode(findByTestId(container, 'verify-copy-proof-btn'));
    });

    expect(testState.copyTextToClipboard).toHaveBeenCalledTimes(1);
    const plainCopiedText = testState.copyTextToClipboard.mock.calls[0]?.[0] ?? '';
    expect(plainCopiedText).toContain('PDF INTEGRITY VERIFICATION RECEIPT');
    expect(plainCopiedText).not.toContain('Independent hash anchor');
    expect(plainCopiedText).not.toContain(FULL_TX_ID);
  });
});
