// SPDX-License-Identifier: AGPL-3.0-only
// Mounted DOM focus, busy aria-disabled, double-click guard, live-region, viewer exclusion,
// and org/envelope-switch reset tests for eSign Slice 90 (#8934).
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { IntlProvider } from 'use-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { catalog } from '../src/i18n/runtime.ts';
import type { SignSentSignerInput } from '../src/lib/sign-sent-detail-summary.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const clipboardMock = vi.hoisted(() => ({
  copyTextToClipboard: vi.fn(async () => true),
}));

vi.mock('../src/lib/sign-hash.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/sign-hash.ts')>();
  return {
    ...actual,
    copyTextToClipboard: clipboardMock.copyTextToClipboard,
  };
});

const { SignSentProgressHero } = await import('../src/components/sign/sign-sent-progress-hero.tsx');

const SIGNERS: readonly SignSentSignerInput[] = [
  {
    id: 'signer-1',
    name: 'Nguyen Van A',
    roleLabel: 'Ben A',
    signerRole: 'signer',
    routingOrder: 1,
    status: 'signed',
    viewedAt: '2026-12-15T08:00:00.000Z',
    signedAt: '2026-12-15T08:10:00.000Z',
  },
  {
    id: 'signer-2',
    name: 'Tran Thi B',
    roleLabel: 'Ben B',
    signerRole: 'signer',
    routingOrder: 2,
    status: 'viewed',
    viewedAt: '2026-12-15T09:00:00.000Z',
    signedAt: null,
  },
];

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

describe('SignSentProgressHero mounted DOM behavior (Slice 90, #8934)', () => {
  const domHarness = createScopedDomHarness();

  afterEach(async () => {
    clipboardMock.copyTextToClipboard.mockClear();
    await domHarness.teardownScopedDom();
  });

  it('keeps focus on busy action button via aria-disabled, prevents double-fire, announces completion, and resets cleanly on org/envelope switch', async () => {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    let resolveRemind: (() => void) | null = null;
    const onRemindZalo = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveRemind = resolve;
        }),
    );

    const renderWith = (orgSlug: string, envelopeId: string) => (
      <IntlProvider locale="vi" messages={catalog('vi')}>
        <SignSentProgressHero
          orgSlug={orgSlug}
          envelopeId={envelopeId}
          envelopeTitle="Hop dong dich vu"
          status="in_progress"
          routingMode="sequential"
          sourceKind="manual"
          expiresAt="2026-12-20T10:00:00.000Z"
          signers={SIGNERS}
          canWriteSign
          canRemindViaZalo
          canCopyZaloReminder
          canCopyLink
          canExtendExpiry
          hasDownloadablePdf
          hasSealedPdf={false}
          onRemindZalo={onRemindZalo}
          onCopyLink={vi.fn()}
          onExtendExpiry={vi.fn()}
          onDownloadPdf={vi.fn()}
          onDownloadDossier={vi.fn()}
          nowMs={Date.parse('2026-12-15T10:00:00.000Z')}
        />
      </IntlProvider>
    );

    await act(async () => {
      root.render(renderWith('org-alpha', 'env-1'));
    });

    const liveRegion = findByTestId(container, 'sign-sent-hero-live');
    expect(textOf(liveRegion)).toBe('');

    const remindBtn = findByTestId(container, 'sign-sent-action-remind-zalo');
    expect(remindBtn).not.toBeNull();
    remindBtn?.focus();
    expect(globalThis.document.activeElement).toBe(remindBtn);

    // Two rapid synchronous clicks before re-render must only invoke onRemindZalo once.
    await act(async () => {
      clickNode(remindBtn);
      clickNode(remindBtn);
    });

    expect(onRemindZalo).toHaveBeenCalledTimes(1);
    expect(onRemindZalo).toHaveBeenCalledWith('signer-2');
    expect(remindBtn?.getAttribute('aria-disabled')).toBe('true');
    expect(remindBtn?.getAttribute('disabled')).toBeNull();
    expect(globalThis.document.activeElement).toBe(remindBtn);

    await act(async () => {
      resolveRemind?.();
      await Promise.resolve();
    });

    expect(remindBtn?.getAttribute('aria-disabled')).toBeNull();
    expect(textOf(findByTestId(container, 'sign-sent-hero-live'))).not.toBe('');

    const vyCopyBtn = findByTestId(container, 'sign-sent-vy-copy-btn');
    expect(vyCopyBtn).not.toBeNull();
    await act(async () => {
      clickNode(vyCopyBtn);
      await Promise.resolve();
    });
    expect(clipboardMock.copyTextToClipboard).toHaveBeenCalledTimes(1);
    expect(textOf(vyCopyBtn)).toContain('Đã chép');

    // Switch org/envelope: live region and Vy copied state must reset cleanly.
    await act(async () => {
      root.render(renderWith('org-beta', 'env-2'));
    });

    expect(textOf(findByTestId(container, 'sign-sent-hero-live'))).toBe('');
    expect(textOf(findByTestId(container, 'sign-sent-vy-copy-btn'))).toContain('Chép lời nhắc');
  });

  it('excludes all write controls for viewer role while allowing downloads', async () => {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    const onDownloadPdf = vi.fn();
    const onDownloadDossier = vi.fn();

    await act(async () => {
      root.render(
        <IntlProvider locale="vi" messages={catalog('vi')}>
          <SignSentProgressHero
            orgSlug="org-alpha"
            envelopeId="env-viewer"
            envelopeTitle="Hop dong dich vu"
            status="in_progress"
            routingMode="parallel"
            sourceKind="manual"
            expiresAt="2026-12-20T10:00:00.000Z"
            signers={SIGNERS}
            canWriteSign={false}
            canRemindViaZalo
            canCopyZaloReminder
            canCopyLink
            canExtendExpiry
            hasDownloadablePdf
            hasSealedPdf={false}
            onRemindZalo={vi.fn()}
            onCopyLink={vi.fn()}
            onExtendExpiry={vi.fn()}
            onDownloadPdf={onDownloadPdf}
            onDownloadDossier={onDownloadDossier}
            nowMs={Date.parse('2026-12-15T10:00:00.000Z')}
          />
        </IntlProvider>,
      );
    });

    expect(findByTestId(container, 'sign-sent-action-remind-zalo')).toBeNull();
    expect(findByTestId(container, 'sign-sent-action-copy-link')).toBeNull();
    expect(findByTestId(container, 'sign-sent-action-extend-expiry')).toBeNull();
    expect(findByTestId(container, 'sign-sent-vy-copy-btn')).toBeNull();

    const pdfBtn = findByTestId(container, 'sign-sent-action-download-pdf');
    const dossierBtn = findByTestId(container, 'sign-sent-action-download-dossier');
    expect(pdfBtn).not.toBeNull();
    expect(dossierBtn).not.toBeNull();

    await act(async () => {
      clickNode(pdfBtn);
      await Promise.resolve();
    });
    expect(onDownloadPdf).toHaveBeenCalledTimes(1);

    await act(async () => {
      clickNode(dossierBtn);
      await Promise.resolve();
    });
    expect(onDownloadDossier).toHaveBeenCalledTimes(1);
  });
});
