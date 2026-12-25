// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Wave 47A (#12730): Visual Signing Order Flow Preview & Parallel/Sequential Summary.
import type { ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import {
  SigningOrderPreview,
  buildSigningOrderFlow,
  computeActiveSignerSwapOrders,
  type SigningOrderPreviewSigner,
} from '../src/components/sign/signing-order-preview.tsx';
import { catalog } from '../src/i18n/runtime.ts';

function makeSigner(
  overrides: Partial<SigningOrderPreviewSigner> & Pick<SigningOrderPreviewSigner, 'id' | 'name'>,
): SigningOrderPreviewSigner {
  return {
    email: `${overrides.id}@example.vn`,
    routingOrder: 1,
    signerRole: 'signer',
    roleLabel: null,
    deliveryMode: 'email',
    ...overrides,
  };
}

function renderWithIntl(locale: 'vi' | 'en', node: ReactElement): string {
  return renderToStaticMarkup(
    <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
      {node}
    </IntlProvider>,
  );
}

describe('Wave 47A (#12730): buildSigningOrderFlow deterministic model', () => {
  it('orders sequential signers by routingOrder, separates CC recipients, and keeps stable tie order', () => {
    const signers: SigningOrderPreviewSigner[] = [
      makeSigner({ id: 'dir', name: 'Director Tran', routingOrder: 3, signerRole: 'approver', roleLabel: 'Director' }),
      makeSigner({ id: 'cc1', name: 'Legal CC', routingOrder: 4, signerRole: 'cc' }),
      makeSigner({ id: 'emp', name: 'Employee An', routingOrder: 1, signerRole: 'signer', roleLabel: 'Employee' }),
      makeSigner({ id: 'acc', name: 'Accountant Binh', routingOrder: 2, signerRole: 'signer', roleLabel: 'Accountant' }),
    ];

    const flow = buildSigningOrderFlow(signers, 'sequential');
    expect(flow.routingMode).toBe('sequential');
    expect(flow.activeSignerCount).toBe(3);
    expect(flow.totalRecipientCount).toBe(4);
    expect(flow.hasDuplicateOrders).toBe(false);
    expect(flow.steps.map((step) => ({
      stepNumber: step.stepNumber,
      routingOrder: step.routingOrder,
      ids: step.signers.map((s) => s.id),
      isParallelGroup: step.isParallelGroup,
    }))).toEqual([
      { stepNumber: 1, routingOrder: 1, ids: ['emp'], isParallelGroup: false },
      { stepNumber: 2, routingOrder: 2, ids: ['acc'], isParallelGroup: false },
      { stepNumber: 3, routingOrder: 3, ids: ['dir'], isParallelGroup: false },
    ]);
    expect(flow.ccRecipients.map((s) => s.id)).toEqual(['cc1']);
  });

  it('groups duplicate routingOrder signers into a shared step and flags hasDuplicateOrders', () => {
    const signers: SigningOrderPreviewSigner[] = [
      makeSigner({ id: 's1', name: 'Signer 1', routingOrder: 1 }),
      makeSigner({ id: 's2', name: 'Signer 2', routingOrder: 1 }),
      makeSigner({ id: 's3', name: 'Signer 3', routingOrder: 2 }),
    ];

    const flow = buildSigningOrderFlow(signers, 'sequential');
    expect(flow.hasDuplicateOrders).toBe(true);
    expect(flow.steps).toHaveLength(2);
    expect(flow.steps[0]?.isParallelGroup).toBe(true);
    expect(flow.steps[0]?.signers.map((s) => s.id)).toEqual(['s1', 's2']);
    expect(flow.steps[1]?.isParallelGroup).toBe(false);
    expect(flow.steps[1]?.signers.map((s) => s.id)).toEqual(['s3']);
  });

  it('collapses all active signers into one parallel group in parallel mode', () => {
    const signers: SigningOrderPreviewSigner[] = [
      makeSigner({ id: 's1', name: 'Signer 1', routingOrder: 1 }),
      makeSigner({ id: 's2', name: 'Signer 2', routingOrder: 2 }),
      makeSigner({ id: 'cc1', name: 'Archive CC', routingOrder: 3, signerRole: 'cc' }),
    ];

    const flow = buildSigningOrderFlow(signers, 'parallel');
    expect(flow.activeSignerCount).toBe(2);
    expect(flow.hasDuplicateOrders).toBe(false);
    expect(flow.steps).toHaveLength(1);
    expect(flow.steps[0]?.isParallelGroup).toBe(true);
    expect(flow.steps[0]?.signers.map((s) => s.id)).toEqual(['s1', 's2']);
    expect(flow.ccRecipients.map((s) => s.id)).toEqual(['cc1']);
  });

  it('handles empty or CC-only recipient lists cleanly', () => {
    const emptyFlow = buildSigningOrderFlow([], 'sequential');
    expect(emptyFlow.steps).toEqual([]);
    expect(emptyFlow.activeSignerCount).toBe(0);

    const ccOnlyFlow = buildSigningOrderFlow(
      [makeSigner({ id: 'cc1', name: 'Audit CC', routingOrder: 1, signerRole: 'cc' })],
      'parallel',
    );
    expect(ccOnlyFlow.steps).toEqual([]);
    expect(ccOnlyFlow.activeSignerCount).toBe(0);
    expect(ccOnlyFlow.ccRecipients).toHaveLength(1);
  });

  it('swaps active signers across an intervening CC recipient via computeActiveSignerSwapOrders', () => {
    const signersWithMidCc: SigningOrderPreviewSigner[] = [
      makeSigner({ id: 'a', name: 'Signer A', routingOrder: 1, signerRole: 'signer' }),
      makeSigner({ id: 'cc', name: 'Middle CC', routingOrder: 2, signerRole: 'cc' }),
      makeSigner({ id: 'b', name: 'Signer B', routingOrder: 3, signerRole: 'approver' }),
    ];

    expect(computeActiveSignerSwapOrders(signersWithMidCc, 'a', 1)).toEqual([
      { signerId: 'b', routingOrder: 1 },
      { signerId: 'cc', routingOrder: 2 },
      { signerId: 'a', routingOrder: 3 },
    ]);
    expect(computeActiveSignerSwapOrders(signersWithMidCc, 'b', -1)).toEqual([
      { signerId: 'b', routingOrder: 1 },
      { signerId: 'cc', routingOrder: 2 },
      { signerId: 'a', routingOrder: 3 },
    ]);
    expect(computeActiveSignerSwapOrders(signersWithMidCc, 'a', -1)).toBeNull();
    expect(computeActiveSignerSwapOrders(signersWithMidCc, 'b', 1)).toBeNull();
    expect(computeActiveSignerSwapOrders(signersWithMidCc, 'cc', 1)).toBeNull();
  });
});

describe('Wave 47A (#12730): SigningOrderPreview rendering (VI and EN)', () => {
  const multiSigners: SigningOrderPreviewSigner[] = [
    makeSigner({ id: 'emp', name: 'Nguyen Van An', routingOrder: 1, signerRole: 'signer', roleLabel: 'Employee', deliveryMode: 'email' }),
    makeSigner({ id: 'acc', name: 'Tran Thi Binh', routingOrder: 2, signerRole: 'signer', roleLabel: 'Accountant', deliveryMode: 'link' }),
    makeSigner({ id: 'dir', name: 'Le Quoc Cuong', routingOrder: 3, signerRole: 'approver', roleLabel: 'Director', deliveryMode: 'email' }),
    makeSigner({ id: 'cc', name: 'HR Archive', routingOrder: 4, signerRole: 'cc' }),
  ];

  it('renders sequential visual step strip, role badges, CC footer, and 44px reorder controls in VI and EN', () => {
    const viHtml = renderWithIntl(
      'vi',
      <SigningOrderPreview
        signers={multiSigners}
        routingMode="sequential"
        canEdit
        onChangeRoutingMode={vi.fn()}
        onMoveSigner={vi.fn()}
      />,
    );

    expect(viHtml).toContain('Xem trước thứ tự ký');
    expect(viHtml).toContain('Ký tuần tự');
    expect(viHtml).toContain('3 bước cho 3 người ký lần lượt.');
    expect(viHtml).toContain('Bước 1');
    expect(viHtml).toContain('Bước 2');
    expect(viHtml).toContain('Bước 3');
    expect(viHtml).toContain('Nguyen Van An');
    expect(viHtml).toContain('Tran Thi Binh');
    expect(viHtml).toContain('Le Quoc Cuong');
    expect(viHtml).toContain('Người duyệt');
    expect(viHtml).toContain('Gửi email tự động');
    expect(viHtml).toContain('Tự gửi liên kết');
    expect(viHtml).toContain('Nhận bản sao khi hoàn tất: HR Archive');
    expect(viHtml).toContain('data-testid="signing-order-preview-move-up-acc"');
    expect(viHtml).toContain('data-testid="signing-order-preview-move-down-acc"');
    expect(viHtml).toContain('min-h-11');

    const enHtml = renderWithIntl(
      'en',
      <SigningOrderPreview
        signers={multiSigners}
        routingMode="sequential"
        canEdit
        compact
        onChangeRoutingMode={vi.fn()}
        onMoveSigner={vi.fn()}
      />,
    );

    expect(enHtml).toContain('Signing order preview');
    expect(enHtml).toContain('Sequential');
    expect(enHtml).toContain('3 steps for 3 signers in order.');
    expect(enHtml).toContain('Step 1');
    expect(enHtml).toContain('Step 2');
    expect(enHtml).toContain('Step 3');
    expect(enHtml).toContain('Approver');
    expect(enHtml).toContain('Auto email');
    expect(enHtml).toContain('Share link');
    expect(enHtml).toContain('CC after completion: HR Archive');
    expect(enHtml).toContain('Move Tran Thi Binh earlier');
    expect(enHtml).toContain('Move Tran Thi Binh later');
    // Step 1 move-up and last active signer move-down must be disabled even when CC follows.
    expect(enHtml).toMatch(/disabled=""[^>]*data-testid="signing-order-preview-move-up-emp"/);
    expect(enHtml).toMatch(/disabled=""[^>]*data-testid="signing-order-preview-move-down-dir"/);
    // Active mode toggle button remains enabled for contrast and keyboard focus.
    expect(enHtml).toMatch(/aria-pressed="true"[^>]*data-testid="signing-order-preview-mode-sequential-btn"/);
    expect(enHtml).not.toMatch(/disabled=""[^>]*data-testid="signing-order-preview-mode-sequential-btn"/);
  });

  it('renders singular step label when duplicate sequential orders collapse to 1 step', () => {
    const dupSigners: SigningOrderPreviewSigner[] = [
      makeSigner({ id: 's1', name: 'Signer One', routingOrder: 1 }),
      makeSigner({ id: 's2', name: 'Signer Two', routingOrder: 1 }),
    ];
    const enHtml = renderWithIntl(
      'en',
      <SigningOrderPreview
        signers={dupSigners}
        routingMode="sequential"
      />,
    );
    expect(enHtml).toContain('1 step for 2 signers together.');
    expect(enHtml).toContain('data-testid="signing-order-preview-duplicate-order-note"');
  });

  it('keeps reorder buttons enabled across an intervening CC recipient and disables all controls while busy', () => {
    const midCcSigners: SigningOrderPreviewSigner[] = [
      makeSigner({ id: 'a', name: 'Signer A', routingOrder: 1, signerRole: 'signer' }),
      makeSigner({ id: 'cc', name: 'Middle CC', routingOrder: 2, signerRole: 'cc' }),
      makeSigner({ id: 'b', name: 'Signer B', routingOrder: 3, signerRole: 'approver' }),
    ];

    const editableHtml = renderWithIntl(
      'en',
      <SigningOrderPreview
        signers={midCcSigners}
        routingMode="sequential"
        canEdit
        onChangeRoutingMode={vi.fn()}
        onMoveSigner={vi.fn()}
      />,
    );
    expect(editableHtml).not.toMatch(/disabled=""[^>]*data-testid="signing-order-preview-move-down-a"/);
    expect(editableHtml).not.toMatch(/disabled=""[^>]*data-testid="signing-order-preview-move-up-b"/);
    expect(editableHtml).toMatch(/disabled=""[^>]*data-testid="signing-order-preview-move-up-a"/);
    expect(editableHtml).toMatch(/disabled=""[^>]*data-testid="signing-order-preview-move-down-b"/);

    const busyHtml = renderWithIntl(
      'en',
      <SigningOrderPreview
        signers={midCcSigners}
        routingMode="sequential"
        canEdit
        busy
        onChangeRoutingMode={vi.fn()}
        onMoveSigner={vi.fn()}
      />,
    );
    expect(busyHtml).toMatch(/disabled=""[^>]*data-testid="signing-order-preview-move-down-a"/);
    expect(busyHtml).toMatch(/disabled=""[^>]*data-testid="signing-order-preview-mode-parallel-btn"/);
  });

  it('renders parallel all-at-once view without reorder buttons in VI and EN', () => {
    const viHtml = renderWithIntl(
      'vi',
      <SigningOrderPreview
        signers={multiSigners}
        routingMode="parallel"
        canEdit
        onChangeRoutingMode={vi.fn()}
        onMoveSigner={vi.fn()}
      />,
    );

    expect(viHtml).toContain('Ký đồng thời');
    expect(viHtml).toContain('Cả 3 người ký có thể ký cùng lúc.');
    expect(viHtml).toContain('Cùng lúc');
    expect(viHtml).toContain('data-testid="signing-order-preview-parallel-list"');
    expect(viHtml).not.toContain('signing-order-preview-move-up-');

    const enHtml = renderWithIntl(
      'en',
      <SigningOrderPreview
        signers={multiSigners}
        routingMode="parallel"
        canEdit={false}
      />,
    );

    expect(enHtml).toContain('All 3 signers can sign at once.');
    expect(enHtml).toContain('All at once');
    expect(enHtml).not.toContain('signing-order-preview-mode-toggle');
  });

  it('renders empty state when no active signers exist', () => {
    const html = renderWithIntl(
      'en',
      <SigningOrderPreview
        signers={[]}
        routingMode="sequential"
      />,
    );
    expect(html).toContain('data-testid="signing-order-preview-empty"');
    expect(html).toContain('Add at least one signer or approver to preview the signing flow.');
  });

  it('keeps EN and VI signingOrderPreview i18n keys in parity and within 140 chars without em dashes', () => {
    const enMessages = (catalog('en') as unknown as { sign: { signingOrderPreview: Record<string, unknown> } }).sign
      .signingOrderPreview;
    const viMessages = (catalog('vi') as unknown as { sign: { signingOrderPreview: Record<string, unknown> } }).sign
      .signingOrderPreview;

    const flatten = (obj: Record<string, unknown>, prefix = ''): Record<string, string> => {
      const out: Record<string, string> = {};
      for (const [key, value] of Object.entries(obj)) {
        const fullKey = prefix ? `${prefix}.${key}` : key;
        if (typeof value === 'string') {
          out[fullKey] = value;
        } else if (value && typeof value === 'object') {
          Object.assign(out, flatten(value as Record<string, unknown>, fullKey));
        }
      }
      return out;
    };

    const enFlat = flatten(enMessages);
    const viFlat = flatten(viMessages);
    expect(Object.keys(enFlat).sort()).toEqual(Object.keys(viFlat).sort());
    for (const [key, text] of [...Object.entries(enFlat), ...Object.entries(viFlat)]) {
      expect(text.length, `${key} exceeds 140 chars`).toBeLessThanOrEqual(140);
      expect(text, `${key} contains em dash`).not.toMatch(/[\u2013\u2014]/);
    }
  });
});
