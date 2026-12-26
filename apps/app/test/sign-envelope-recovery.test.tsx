// SPDX-License-Identifier: AGPL-3.0-only
// Unit and mounted DOM tests for eSign Wave 41D (Slice 125, #12293):
// Declined / Expired / Voided Envelope 1-Click Recover as New Draft Banner.
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { IntlProvider } from 'use-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SignEnvelopeRecoveryBanner } from '../src/components/sign/SignEnvelopeRecoveryBanner.tsx';
import {
  RECOVERY_DRAFT_TITLE_MAX_LENGTH,
  buildRecoveryContext,
  buildRecoveryDraftInput,
  isEnvelopeRecoverable,
  type EnvelopeRecoveryDraftInput,
  type EnvelopeRecoverySignerLike,
} from '../src/features/sign/envelope-recovery.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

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

const SAMPLE_SIGNERS: readonly EnvelopeRecoverySignerLike[] = [
  {
    id: 's-1',
    name: 'Nguyễn Minh An',
    email: 'an@example.com',
    roleLabel: 'Bên A',
    signerRole: 'signer',
    status: 'signed',
  },
  {
    id: 's-2',
    name: 'Trần Thu Hà',
    email: 'ha@example.com',
    roleLabel: 'Bên B',
    signerRole: 'signer',
    status: 'declined',
    declinedAt: '2026-12-20T09:15:00.000Z',
    declineReason: 'Cần cập nhật lại ngày giao hàng sang 15/01',
  },
  {
    id: 's-3',
    name: 'Lê Hoàng Nam',
    email: 'nam@example.com',
    roleLabel: 'Kế toán',
    signerRole: 'cc',
    status: 'waiting',
  },
];

describe('envelope-recovery pure helpers (Wave 41D, Slice 125, #12293)', () => {
  it('allows recovery only for declined, expired, voided, or past-expiry sent/in_progress standalone envelopes', () => {
    expect(
      isEnvelopeRecoverable({
        status: 'declined',
        sourceKind: 'standalone',
        role: 'owner',
        hasSourceDocument: true,
      }),
    ).toBe(true);
    expect(
      isEnvelopeRecoverable({
        status: 'expired',
        sourceKind: 'standalone',
        role: 'admin',
        hasSourceDocument: true,
      }),
    ).toBe(true);
    expect(
      isEnvelopeRecoverable({
        status: 'voided',
        sourceKind: 'quote',
        role: 'member',
        hasSourceDocument: true,
      }),
    ).toBe(true);
    expect(
      isEnvelopeRecoverable({
        status: 'sent',
        sourceKind: 'standalone',
        role: 'member',
        expiresAt: '2026-12-10T00:00:00.000Z',
        nowMs: Date.parse('2026-12-20T00:00:00.000Z'),
        hasSourceDocument: true,
      }),
    ).toBe(true);

    expect(
      isEnvelopeRecoverable({
        status: 'draft',
        sourceKind: 'standalone',
        role: 'owner',
        hasSourceDocument: true,
      }),
    ).toBe(false);
    expect(
      isEnvelopeRecoverable({
        status: 'completed',
        sourceKind: 'standalone',
        role: 'owner',
        hasSourceDocument: true,
      }),
    ).toBe(false);
    expect(
      isEnvelopeRecoverable({
        status: 'sent',
        sourceKind: 'standalone',
        role: 'owner',
        expiresAt: '2026-12-30T00:00:00.000Z',
        nowMs: Date.parse('2026-12-20T00:00:00.000Z'),
        hasSourceDocument: true,
      }),
    ).toBe(false);
  });

  it('strictly refuses recovery on hr_contract, meeting_minutes, external_archived, viewer role, and missing source docs', () => {
    // hr_contract blocked even for owner, admin, or creator
    expect(
      isEnvelopeRecoverable({
        status: 'declined',
        sourceKind: 'hr_contract',
        role: 'owner',
        userId: 'u-1',
        createdBy: 'u-1',
        hasSourceDocument: true,
      }),
    ).toBe(false);
    expect(
      isEnvelopeRecoverable({
        status: 'expired',
        sourceKind: 'hr_contract',
        role: 'admin',
        hasSourceDocument: true,
      }),
    ).toBe(false);

    // meeting_minutes blocked for all roles
    expect(
      isEnvelopeRecoverable({
        status: 'voided',
        sourceKind: 'meeting_minutes',
        role: 'owner',
        hasSourceDocument: true,
      }),
    ).toBe(false);

    // external_archived blocked
    expect(
      isEnvelopeRecoverable({
        status: 'expired',
        sourceKind: 'external_archived',
        role: 'owner',
        hasSourceDocument: true,
      }),
    ).toBe(false);

    // viewer and canDuplicate=false blocked
    expect(
      isEnvelopeRecoverable({
        status: 'declined',
        sourceKind: 'standalone',
        role: 'viewer',
        hasSourceDocument: true,
      }),
    ).toBe(false);
    expect(
      isEnvelopeRecoverable({
        status: 'declined',
        sourceKind: 'standalone',
        role: 'owner',
        canDuplicate: false,
        hasSourceDocument: true,
      }),
    ).toBe(false);

    // missing source document blocked
    expect(
      isEnvelopeRecoverable({
        status: 'expired',
        sourceKind: 'standalone',
        role: 'owner',
        hasSourceDocument: false,
      }),
    ).toBe(false);
    expect(
      isEnvelopeRecoverable({
        status: 'expired',
        sourceKind: 'standalone',
        role: 'owner',
        sourceFileId: null,
        documentCount: 0,
      }),
    ).toBe(false);
  });

  it('builds recovery context for declined, expired, and voided envelopes with recipient preview cap', () => {
    const declinedCtx = buildRecoveryContext({
      status: 'declined',
      envelopeTitle: 'Hợp đồng cung cấp dịch vụ',
      documentCount: 2,
      fieldCount: 6,
      signers: SAMPLE_SIGNERS,
      declinedAt: '2026-12-20T09:00:00.000Z',
    });
    expect(declinedCtx).toEqual({
      stoppedReasonKind: 'declined',
      stoppedAt: '2026-12-20T09:15:00.000Z',
      declinedByName: 'Trần Thu Hà',
      reasonText: 'Cần cập nhật lại ngày giao hàng sang 15/01',
      documentCount: 2,
      fieldCount: 6,
      recipientCount: 3,
      actionableSignerCount: 2,
      recipientPreviewNames: ['Nguyễn Minh An', 'Trần Thu Hà', 'Lê Hoàng Nam'],
      extraRecipientCount: 0,
    });

    const expiredCtx = buildRecoveryContext({
      status: 'expired',
      envelopeTitle: 'Báo giá tháng 12',
      expiresAt: '2026-12-18T17:00:00.000Z',
      signers: [
        { id: '1', name: 'A', signerRole: 'signer', status: 'expired' },
        { id: '2', name: 'B', signerRole: 'signer', status: 'expired' },
        { id: '3', name: 'C', signerRole: 'signer', status: 'expired' },
        { id: '4', name: 'D', signerRole: 'signer', status: 'expired' },
        { id: '5', name: 'E', signerRole: 'cc', status: 'waiting' },
      ],
    });
    expect(expiredCtx?.stoppedReasonKind).toBe('expired');
    expect(expiredCtx?.stoppedAt).toBe('2026-12-18T17:00:00.000Z');
    expect(expiredCtx?.recipientPreviewNames).toEqual(['A', 'B', 'C', 'D']);
    expect(expiredCtx?.extraRecipientCount).toBe(1);
    expect(expiredCtx?.actionableSignerCount).toBe(4);

    const voidedCtx = buildRecoveryContext({
      status: 'voided',
      envelopeTitle: 'Phụ lục gia hạn',
      voidedAt: '2026-12-19T08:00:00.000Z',
      voidReason: 'Sai mã số thuế bên mua',
    });
    expect(voidedCtx?.stoppedReasonKind).toBe('voided');
    expect(voidedCtx?.stoppedAt).toBe('2026-12-19T08:00:00.000Z');
    expect(voidedCtx?.reasonText).toBe('Sai mã số thuế bên mua');

    expect(
      buildRecoveryContext({
        status: 'completed',
        envelopeTitle: 'Completed doc',
      }),
    ).toBeNull();
  });

  it('builds draft input with autoSend: false, strips stacked suffixes, and clamps length', () => {
    const viDraft = buildRecoveryDraftInput({
      envelopeId: 'env-123',
      title: 'Hợp đồng thiết kế (Bản nháp mới)',
      locale: 'vi',
    });
    expect(viDraft).toEqual({
      envelopeId: 'env-123',
      title: 'Hợp đồng thiết kế (Bản nháp mới)',
      autoSend: false,
    });

    const enDraft = buildRecoveryDraftInput({
      envelopeId: 'env-456',
      title: 'Service Agreement (Copy) (New draft)',
      locale: 'en',
    });
    expect(enDraft).toEqual({
      envelopeId: 'env-456',
      title: 'Service Agreement (New draft)',
      autoSend: false,
    });

    const longDraft = buildRecoveryDraftInput({
      envelopeId: 'env-789',
      title: 'A'.repeat(350),
      locale: 'en',
    });
    expect(longDraft.title.length).toBeLessThanOrEqual(RECOVERY_DRAFT_TITLE_MAX_LENGTH);
    expect(longDraft.title.endsWith(' (New draft)')).toBe(true);
    expect(longDraft.autoSend).toBe(false);
  });
});

describe('SignEnvelopeRecoveryBanner mounted DOM behavior (Wave 41D, Slice 125, #12293)', () => {
  const domHarness = createScopedDomHarness();

  afterEach(async () => {
    await domHarness.teardownScopedDom();
  });

  it('renders declined reason, reminder, >= 44px CTAs, prevents double-click, and never auto-sends', async () => {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    let resolveRecover: (() => void) | null = null;
    const onRecoverDraft = vi.fn(
      (_input: EnvelopeRecoveryDraftInput) =>
        new Promise<void>((resolve) => {
          resolveRecover = resolve;
        }),
    );
    const onCustomizeRecipients = vi.fn();

    await act(async () => {
      root.render(
        <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
          <SignEnvelopeRecoveryBanner
            orgSlug="acme"
            envelopeId="env-declined-1"
            envelopeTitle="Hợp đồng cung cấp phần mềm"
            status="declined"
            sourceKind="standalone"
            role="owner"
            canDuplicate={true}
            hasSourceDocument={true}
            documentCount={2}
            fieldCount={5}
            signers={SAMPLE_SIGNERS}
            declinedAt="2026-12-20T09:15:00.000Z"
            onRecoverDraft={onRecoverDraft}
            onCustomizeRecipients={onCustomizeRecipients}
          />
        </IntlProvider>,
      );
    });

    const banner = findByTestId(container, 'sign-envelope-recovery-banner');
    expect(banner).not.toBeNull();
    expect(textOf(findByTestId(container, 'sign-recovery-reason-summary'))).toContain('Trần Thu Hà');
    expect(textOf(findByTestId(container, 'sign-recovery-reason-summary'))).toContain(
      'Cần cập nhật lại ngày giao hàng sang 15/01',
    );
    expect(textOf(findByTestId(container, 'sign-recovery-reminder'))).toContain('Bản nháp');

    const recoverBtn = findByTestId(container, 'sign-recovery-create-draft-btn');
    const customizeBtn = findByTestId(container, 'sign-recovery-customize-btn');
    expect(recoverBtn?.getAttribute('class')).toContain('min-h-11');
    expect(customizeBtn?.getAttribute('class')).toContain('min-h-11');

    // Click twice rapidly: double-click guard must fire onRecoverDraft only once
    await act(async () => {
      clickNode(recoverBtn);
      clickNode(recoverBtn);
    });

    expect(onRecoverDraft).toHaveBeenCalledTimes(1);
    expect(onRecoverDraft).toHaveBeenCalledWith({
      envelopeId: 'env-declined-1',
      title: 'Hợp đồng cung cấp phần mềm (Bản nháp mới)',
      autoSend: false,
    });
    expect(recoverBtn?.getAttribute('aria-disabled')).toBe('true');
    expect(recoverBtn?.getAttribute('disabled')).toBeNull();

    await act(async () => {
      resolveRecover?.();
    });

    expect(textOf(findByTestId(container, 'sign-envelope-recovery-live'))).toContain('Đã tạo bản nháp mới');

    await act(async () => {
      clickNode(customizeBtn);
    });
    expect(onCustomizeRecipients).toHaveBeenCalledTimes(1);
  });

  it('renders English copy for expired and voided envelopes and hides on confidential or unauthorized envelopes', async () => {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    const onRecoverDraft = vi.fn(async () => {});

    // Expired in EN
    await act(async () => {
      root.render(
        <IntlProvider locale="en" messages={catalog('en')} timeZone="Asia/Ho_Chi_Minh">
          <SignEnvelopeRecoveryBanner
            orgSlug="acme"
            envelopeId="env-exp-1"
            envelopeTitle="Q4 Retainer Agreement"
            status="expired"
            sourceKind="standalone"
            role="admin"
            canDuplicate={true}
            hasSourceDocument={true}
            documentCount={1}
            fieldCount={3}
            signers={SAMPLE_SIGNERS.slice(0, 1)}
            expiresAt="2026-12-18T10:00:00.000Z"
            onRecoverDraft={onRecoverDraft}
          />
        </IntlProvider>,
      );
    });

    expect(findByTestId(container, 'sign-envelope-recovery-banner')).not.toBeNull();
    expect(textOf(findByTestId(container, 'sign-recovery-create-draft-btn'))).toBe('Recover as New Draft');
    expect(textOf(findByTestId(container, 'sign-recovery-reason-summary'))).toContain('expired');

    // Voided in EN
    await act(async () => {
      root.render(
        <IntlProvider locale="en" messages={catalog('en')} timeZone="Asia/Ho_Chi_Minh">
          <SignEnvelopeRecoveryBanner
            orgSlug="acme"
            envelopeId="env-void-1"
            envelopeTitle="Q4 Retainer Agreement"
            status="voided"
            sourceKind="standalone"
            role="member"
            canDuplicate={true}
            hasSourceDocument={true}
            documentCount={1}
            fieldCount={2}
            signers={SAMPLE_SIGNERS.slice(0, 1)}
            voidedAt="2026-12-19T12:00:00.000Z"
            voidReason="Wrong unit price on line 2"
            onRecoverDraft={onRecoverDraft}
          />
        </IntlProvider>,
      );
    });

    expect(textOf(findByTestId(container, 'sign-recovery-reason-summary'))).toContain(
      'Wrong unit price on line 2',
    );

    // System voidReason localized in VI
    await act(async () => {
      root.render(
        <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
          <SignEnvelopeRecoveryBanner
            orgSlug="acme"
            envelopeId="env-void-sys-1"
            envelopeTitle="Hợp đồng mẫu"
            status="voided"
            sourceKind="standalone"
            role="member"
            canDuplicate={true}
            hasSourceDocument={true}
            documentCount={1}
            fieldCount={1}
            signers={SAMPLE_SIGNERS.slice(0, 1)}
            voidReason="bulk_send_cancelled"
            onRecoverDraft={onRecoverDraft}
          />
        </IntlProvider>,
      );
    });
    expect(textOf(findByTestId(container, 'sign-recovery-reason-summary'))).toContain(
      'Đợt gửi hàng loạt đã bị hủy',
    );

    // Confidential hr_contract -> must render nothing
    await act(async () => {
      root.render(
        <IntlProvider locale="en" messages={catalog('en')} timeZone="Asia/Ho_Chi_Minh">
          <SignEnvelopeRecoveryBanner
            orgSlug="acme"
            envelopeId="env-hr-1"
            envelopeTitle="Employment Contract"
            status="declined"
            sourceKind="hr_contract"
            role="owner"
            canDuplicate={true}
            hasSourceDocument={true}
            signers={SAMPLE_SIGNERS}
            onRecoverDraft={onRecoverDraft}
          />
        </IntlProvider>,
      );
    });
    expect(findByTestId(container, 'sign-envelope-recovery-banner')).toBeNull();

    // Confidential meeting_minutes -> must render nothing
    await act(async () => {
      root.render(
        <IntlProvider locale="en" messages={catalog('en')} timeZone="Asia/Ho_Chi_Minh">
          <SignEnvelopeRecoveryBanner
            orgSlug="acme"
            envelopeId="env-min-1"
            envelopeTitle="Board Minutes"
            status="voided"
            sourceKind="meeting_minutes"
            role="owner"
            canDuplicate={true}
            hasSourceDocument={true}
            signers={SAMPLE_SIGNERS}
            onRecoverDraft={onRecoverDraft}
          />
        </IntlProvider>,
      );
    });
    expect(findByTestId(container, 'sign-envelope-recovery-banner')).toBeNull();

    // Viewer role -> must render nothing
    await act(async () => {
      root.render(
        <IntlProvider locale="en" messages={catalog('en')} timeZone="Asia/Ho_Chi_Minh">
          <SignEnvelopeRecoveryBanner
            orgSlug="acme"
            envelopeId="env-viewer-1"
            envelopeTitle="Standard NDA"
            status="expired"
            sourceKind="standalone"
            role="viewer"
            canDuplicate={false}
            hasSourceDocument={true}
            signers={SAMPLE_SIGNERS}
            onRecoverDraft={onRecoverDraft}
          />
        </IntlProvider>,
      );
    });
    expect(findByTestId(container, 'sign-envelope-recovery-banner')).toBeNull();
  });

  it('surfaces inline error on failure and clears error when switching envelopeId', async () => {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    const onRecoverDraft = vi.fn(async () => {
      throw new Error('Duplicate failed');
    });

    await act(async () => {
      root.render(
        <IntlProvider locale="en" messages={catalog('en')} timeZone="Asia/Ho_Chi_Minh">
          <SignEnvelopeRecoveryBanner
            orgSlug="acme"
            envelopeId="env-err-1"
            envelopeTitle="Broken Packet"
            status="voided"
            sourceKind="standalone"
            role="owner"
            canDuplicate={true}
            hasSourceDocument={true}
            signers={SAMPLE_SIGNERS}
            onRecoverDraft={onRecoverDraft}
          />
        </IntlProvider>,
      );
    });

    await act(async () => {
      clickNode(findByTestId(container, 'sign-recovery-create-draft-btn'));
    });

    expect(textOf(findByTestId(container, 'sign-recovery-error'))).toContain('Duplicate failed');

    // Switching envelopeId resets error cleanly
    await act(async () => {
      root.render(
        <IntlProvider locale="en" messages={catalog('en')} timeZone="Asia/Ho_Chi_Minh">
          <SignEnvelopeRecoveryBanner
            orgSlug="acme"
            envelopeId="env-err-2"
            envelopeTitle="Next Packet"
            status="expired"
            sourceKind="standalone"
            role="owner"
            canDuplicate={true}
            hasSourceDocument={true}
            signers={SAMPLE_SIGNERS}
            onRecoverDraft={onRecoverDraft}
          />
        </IntlProvider>,
      );
    });

    expect(findByTestId(container, 'sign-recovery-error')).toBeNull();
  });
});
