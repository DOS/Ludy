// SPDX-License-Identifier: AGPL-3.0-only
// Unit, i18n, SSR, and mounted DOM tests for eSign Wave 49C (Slice 166, #12812):
// Declined & Voided Envelope Recovery Helper Card.
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DeclinedRecoveryCard } from '../src/components/sign/declined-recovery-card.tsx';
import {
  MAX_SANITIZED_REASON_LENGTH,
  buildDeclinedClarificationMessage,
  buildDeclinedRecoverySummary,
  formatDeclinedRecoveryIct,
  isDeclinedOrVoidedStatus,
  sanitizeRecoveryText,
  type DeclinedRecoveryAuditEventLike,
  type DeclinedRecoverySignerLike,
} from '../src/features/sign/declined-recovery-helper.ts';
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

const SAMPLE_SIGNERS: readonly DeclinedRecoverySignerLike[] = [
  {
    id: 's-1',
    name: 'Nguyễn Minh An',
    roleLabel: 'Bên A',
    signerRole: 'signer',
    status: 'signed',
  },
  {
    id: 's-2',
    name: 'Trần Thu Hà',
    roleLabel: 'Bên B',
    signerRole: 'signer',
    status: 'declined',
    declinedAt: '2026-12-20T18:30:00.000Z',
    declineReason: 'Cần cập nhật lại ngày giao hàng\n\tsang 15/01/2027',
  },
];

const SAMPLE_VOID_EVENTS: readonly DeclinedRecoveryAuditEventLike[] = [
  {
    id: 'ev-1',
    seq: 1,
    eventType: 'envelope_sent',
    actorType: 'member',
    actorLabel: 'Lê Quốc Bảo',
    occurredAt: '2026-12-19T02:00:00.000Z',
  },
  {
    id: 'ev-2',
    seq: 5,
    eventType: 'envelope_voided',
    actorType: 'member',
    actorLabel: 'Phạm Thị Mai',
    occurredAt: '2026-12-20T09:15:00.000Z',
    payload: { reason: 'Sai số thuế VAT trên phụ lục 01' },
  },
];

describe('declined-recovery-helper pure functions (Wave 49C, Slice 166, #12812)', () => {
  it('recognizes only declined and voided envelope statuses', () => {
    expect(isDeclinedOrVoidedStatus('declined')).toBe(true);
    expect(isDeclinedOrVoidedStatus('voided')).toBe(true);
    expect(isDeclinedOrVoidedStatus('draft')).toBe(false);
    expect(isDeclinedOrVoidedStatus('sent')).toBe(false);
    expect(isDeclinedOrVoidedStatus('in_progress')).toBe(false);
    expect(isDeclinedOrVoidedStatus('completed')).toBe(false);
    expect(isDeclinedOrVoidedStatus('expired')).toBe(false);
  });

  it('sanitizes control characters, bidi overrides, extra whitespace, and truncates safely', () => {
    expect(sanitizeRecoveryText('  Xin\r\nchào\t\u0000\u202Ebạn  ')).toBe('Xin chào bạn');
    expect(sanitizeRecoveryText('   \n\t  ')).toBeNull();
    expect(sanitizeRecoveryText(null)).toBeNull();

    const longInput = 'a'.repeat(MAX_SANITIZED_REASON_LENGTH + 40);
    const sanitized = sanitizeRecoveryText(longInput);
    expect(sanitized).not.toBeNull();
    expect(sanitized!.length).toBeLessThanOrEqual(MAX_SANITIZED_REASON_LENGTH);
    expect(sanitized!.endsWith('...')).toBe(true);
  });

  it('formats ISO timestamps strictly in ICT (Asia/Ho_Chi_Minh, UTC+7) across date boundaries', () => {
    // 2026-12-20T18:30:00Z + 7h = 2026-12-21 01:30 ICT
    expect(formatDeclinedRecoveryIct('2026-12-20T18:30:00.000Z', 'vi')).toBe(
      '01:30 ICT, 21/12/2026',
    );
    expect(formatDeclinedRecoveryIct('2026-12-20T18:30:00.000Z', 'en')).toBe(
      '2026-12-21 01:30 ICT',
    );
    expect(formatDeclinedRecoveryIct('not-a-date', 'vi')).toBeNull();
    expect(formatDeclinedRecoveryIct(null, 'en')).toBeNull();
  });

  it('extracts declined signer actor, role, ICT timestamp, sanitized reason, and VI/EN clarification notes', () => {
    const viSummary = buildDeclinedRecoverySummary({
      status: 'declined',
      envelopeTitle: 'Hợp đồng cung cấp dịch vụ 2027',
      signers: SAMPLE_SIGNERS,
      locale: 'vi',
    });

    expect(viSummary).not.toBeNull();
    expect(viSummary!.status).toBe('declined');
    expect(viSummary!.actorName).toBe('Trần Thu Hà');
    expect(viSummary!.actorRole).toBe('Bên B');
    expect(viSummary!.occurredAtIct).toBe('01:30 ICT, 21/12/2026');
    expect(viSummary!.reason).toBe('Cần cập nhật lại ngày giao hàng sang 15/01/2027');
    expect(viSummary!.clarificationMessage).toContain('Chào anh/chị Trần Thu Hà,');
    expect(viSummary!.clarificationMessage).toContain('01:30 ICT, 21/12/2026');
    expect(viSummary!.clarificationMessage).toContain('Cần cập nhật lại ngày giao hàng sang 15/01/2027');
    expect(viSummary!.clarificationMessage).not.toMatch(/[—–]/);

    const enSummary = buildDeclinedRecoverySummary({
      status: 'declined',
      envelopeTitle: 'Service Agreement 2027',
      signers: SAMPLE_SIGNERS,
      locale: 'en',
    });

    expect(enSummary).not.toBeNull();
    expect(enSummary!.occurredAtIct).toBe('2026-12-21 01:30 ICT');
    expect(enSummary!.clarificationMessage).toContain('Hello Trần Thu Hà,');
    expect(enSummary!.clarificationMessage).toContain('Service Agreement 2027');
    expect(enSummary!.clarificationMessage).not.toMatch(/[—–]/);
  });

  it('falls back to audit events when signer records omit decline details or on voided envelopes', () => {
    const declinedFromAudit = buildDeclinedRecoverySummary({
      status: 'declined',
      envelopeTitle: 'Báo giá thiết kế',
      events: [
        {
          seq: 4,
          eventType: 'signer_declined',
          actorType: 'signer',
          actorLabel: 'Đỗ Minh Quân',
          occurredAt: '2026-12-21T03:05:00.000Z',
          payload: { declineReason: 'Sai đơn giá hạng mục 2' },
        },
      ],
      locale: 'vi',
    });

    expect(declinedFromAudit).not.toBeNull();
    expect(declinedFromAudit!.actorName).toBe('Đỗ Minh Quân');
    expect(declinedFromAudit!.actorRole).toBe('Người ký');
    expect(declinedFromAudit!.occurredAtIct).toBe('10:05 ICT, 21/12/2026');
    expect(declinedFromAudit!.reason).toBe('Sai đơn giá hạng mục 2');

    const voidedSummary = buildDeclinedRecoverySummary({
      status: 'voided',
      envelopeTitle: 'Phụ lục gia hạn 01',
      voidedAt: '2026-12-20T09:15:00.000Z',
      events: SAMPLE_VOID_EVENTS,
      locale: 'vi',
    });

    expect(voidedSummary).not.toBeNull();
    expect(voidedSummary!.status).toBe('voided');
    expect(voidedSummary!.actorName).toBe('Phạm Thị Mai');
    expect(voidedSummary!.actorRole).toBe('Nội bộ');
    expect(voidedSummary!.occurredAtIct).toBe('16:15 ICT, 20/12/2026');
    expect(voidedSummary!.reason).toBe('Sai số thuế VAT trên phụ lục 01');
    expect(voidedSummary!.clarificationMessage).toContain('Phụ lục gia hạn 01');
    expect(voidedSummary!.clarificationMessage).not.toMatch(/[—–]/);
  });

  it('classifies system void reason codes and returns null for non-declined/voided statuses', () => {
    const bulkCancelled = buildDeclinedRecoverySummary({
      status: 'voided',
      envelopeTitle: 'Batch Contract',
      voidReason: 'bulk_send_cancelled',
      locale: 'en',
    });
    expect(bulkCancelled!.voidReasonCode).toBe('bulk_send_cancelled');
    expect(bulkCancelled!.clarificationMessage).toContain('Bulk send batch was cancelled');

    const superseded = buildDeclinedRecoverySummary({
      status: 'voided',
      envelopeTitle: 'Hợp đồng cũ',
      voidReason: 'Superseded by revision',
      locale: 'vi',
    });
    expect(superseded!.voidReasonCode).toBe('superseded_by_revision');
    expect(superseded!.clarificationMessage).toContain('Đã thay thế bởi phiên bản mới hơn');

    expect(
      buildDeclinedRecoverySummary({
        status: 'completed',
        envelopeTitle: 'Done',
      }),
    ).toBeNull();
    expect(
      buildDeclinedRecoverySummary({
        status: 'draft',
        envelopeTitle: 'Draft',
      }),
    ).toBeNull();
    expect(
      buildDeclinedRecoverySummary({
        status: 'declined',
        sourceKind: 'hr_contract',
        envelopeTitle: 'Hợp đồng lao động mật',
      }),
    ).toBeNull();
    expect(
      buildDeclinedRecoverySummary({
        status: 'voided',
        sourceKind: 'meeting_minutes',
        envelopeTitle: 'Biên bản họp mật',
      }),
    ).toBeNull();
  });

  it('builds fallback clarification messages when title, actor, timestamp, and reason are missing', () => {
    const msgVi = buildDeclinedClarificationMessage({
      status: 'declined',
      envelopeTitle: '   ',
      actorName: null,
      occurredAtIct: null,
      reason: null,
      voidReasonCode: null,
      locale: 'vi',
    });
    expect(msgVi).toContain('Hồ sơ ký điện tử');
    expect(msgVi).not.toMatch(/[—–]/);

    const msgEn = buildDeclinedClarificationMessage({
      status: 'voided',
      envelopeTitle: '',
      actorName: null,
      occurredAtIct: null,
      reason: null,
      voidReasonCode: null,
      locale: 'en',
    });
    expect(msgEn).toContain('eSign envelope');
    expect(msgEn).not.toMatch(/[—–]/);
  });
});

describe('sign.declinedRecovery i18n parity and hygiene', () => {
  it('maintains exact key parity between en and vi, <= 140 chars per key, and zero em/en dashes', () => {
    const enMessages = catalog('en').sign.declinedRecovery as Record<string, string>;
    const viMessages = catalog('vi').sign.declinedRecovery as Record<string, string>;

    const enKeys = Object.keys(enMessages).sort();
    const viKeys = Object.keys(viMessages).sort();
    expect(enKeys).toEqual(viKeys);
    expect(enKeys.length).toBeGreaterThan(15);

    for (const key of enKeys) {
      const enVal = enMessages[key] ?? '';
      const viVal = viMessages[key] ?? '';
      expect(enVal.length).toBeGreaterThan(0);
      expect(viVal.length).toBeGreaterThan(0);
      expect(enVal.length, `en.sign.declinedRecovery.${key} exceeded 140 chars`).toBeLessThanOrEqual(140);
      expect(viVal.length, `vi.sign.declinedRecovery.${key} exceeded 140 chars`).toBeLessThanOrEqual(140);
      expect(enVal, `en.sign.declinedRecovery.${key} contains em/en dash`).not.toMatch(/[—–]/);
      expect(viVal, `vi.sign.declinedRecovery.${key} contains em/en dash`).not.toMatch(/[—–]/);
    }
  });
});

describe('DeclinedRecoveryCard SSR and mounted DOM behavior', () => {
  let cleanupDom: (() => void) | null = null;
  let unmountRoot: (() => void) | null = null;

  afterEach(() => {
    if (unmountRoot) {
      act(() => {
        unmountRoot?.();
      });
      unmountRoot = null;
    }
    if (cleanupDom) {
      cleanupDom();
      cleanupDom = null;
    }
  });

  function mountCard(
    props: React.ComponentProps<typeof DeclinedRecoveryCard>,
    locale: 'vi' | 'en' = 'vi',
  ) {
    const harness = createScopedDomHarness();
    cleanupDom = harness.cleanup;
    const container = harness.document.createElement('div');
    harness.document.body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    unmountRoot = () => root.unmount();

    const renderWith = (
      nextProps: React.ComponentProps<typeof DeclinedRecoveryCard>,
      nextLocale: 'vi' | 'en' = locale,
    ) => {
      act(() => {
        root.render(
          <IntlProvider locale={nextLocale} messages={catalog(nextLocale)}>
            <DeclinedRecoveryCard {...nextProps} />
          </IntlProvider>,
        );
      });
    };

    renderWith(props, locale);
    return { container, renderWith };
  }

  it('SSR renders nothing for non-declined/voided statuses and renders full card with 375px wrapping classes for declined', () => {
    const draftHtml = renderToStaticMarkup(
      <IntlProvider locale="vi" messages={catalog('vi')}>
        <DeclinedRecoveryCard
          envelopeId="env-1"
          envelopeTitle="Hợp đồng thử việc"
          status="sent"
          canDuplicate={true}
        />
      </IntlProvider>,
    );
    expect(draftHtml).toBe('');

    const declinedHtml = renderToStaticMarkup(
      <IntlProvider locale="vi" messages={catalog('vi')}>
        <DeclinedRecoveryCard
          envelopeId="env-2"
          envelopeTitle="Hợp đồng dịch vụ 2027"
          status="declined"
          signers={SAMPLE_SIGNERS}
          canDuplicate={true}
          onReissueDraft={() => {}}
        />
      </IntlProvider>,
    );
    expect(declinedHtml).toContain('data-testid="declined-recovery-card"');
    expect(declinedHtml).toContain('Trần Thu Hà (Bên B)');
    expect(declinedHtml).toContain('01:30 ICT, 21/12/2026');
    expect(declinedHtml).toContain('min-h-11');
    expect(declinedHtml).toContain('[overflow-wrap:anywhere]');
  });

  it('copies Zalo/Email clarification note on click and handles copy failures gracefully', async () => {
    const copiedTexts: string[] = [];
    const onCopyText = vi.fn(async (text: string) => {
      copiedTexts.push(text);
      return true;
    });

    const { container, renderWith } = mountCard(
      {
        envelopeId: 'env-copy-1',
        envelopeTitle: 'Hợp đồng mua bán',
        status: 'declined',
        signers: SAMPLE_SIGNERS,
        canDuplicate: true,
        onReissueDraft: vi.fn(),
        onCopyText,
      },
      'vi',
    );

    const copyBtn = findByTestId(container, 'declined-recovery-copy-btn');
    expect(copyBtn).not.toBeNull();
    expect(copyBtn?.getAttribute('class')).toContain('min-h-11');

    await act(async () => {
      clickNode(copyBtn);
    });

    expect(onCopyText).toHaveBeenCalledTimes(1);
    expect(copiedTexts[0]).toContain('Chào anh/chị Trần Thu Hà,');
    expect(textOf(findByTestId(container, 'declined-recovery-copy-btn'))).toContain(
      'Đã sao chép tin nhắn',
    );
    expect(textOf(findByTestId(container, 'declined-recovery-live'))).toContain(
      'Đã sao chép tin nhắn trao đổi',
    );

    // Re-render with failing clipboard handler on a new envelope
    const failingCopy = vi.fn(async () => false);
    renderWith(
      {
        envelopeId: 'env-copy-2',
        envelopeTitle: 'Hợp đồng mua bán 2',
        status: 'voided',
        voidedAt: '2026-12-20T09:15:00.000Z',
        events: SAMPLE_VOID_EVENTS,
        canDuplicate: false,
        onCopyText: failingCopy,
      },
      'vi',
    );

    await act(async () => {
      clickNode(findByTestId(container, 'declined-recovery-copy-btn'));
    });

    expect(failingCopy).toHaveBeenCalledTimes(1);
    expect(findByTestId(container, 'declined-recovery-copy-error')).not.toBeNull();
  });

  it('gates the re-issue fresh draft CTA by canDuplicate and handles re-issue click and errors', async () => {
    const onReissueDraft = vi.fn(async () => {});
    const { container, renderWith } = mountCard(
      {
        envelopeId: 'env-perm-1',
        envelopeTitle: 'NDA 2027',
        status: 'voided',
        voidedAt: '2026-12-20T09:15:00.000Z',
        voidReason: 'bulk_send_cancelled',
        events: SAMPLE_VOID_EVENTS,
        canDuplicate: false,
        onReissueDraft,
      },
      'en',
    );

    expect(findByTestId(container, 'declined-recovery-reissue-btn')).toBeNull();
    expect(findByTestId(container, 'declined-recovery-readonly-hint')).not.toBeNull();
    expect(textOf(findByTestId(container, 'declined-recovery-reason'))).toContain(
      'Bulk send batch was cancelled',
    );

    // Enable canDuplicate and verify 1-click CTA works
    renderWith(
      {
        envelopeId: 'env-perm-1',
        envelopeTitle: 'NDA 2027',
        status: 'voided',
        voidedAt: '2026-12-20T09:15:00.000Z',
        voidReason: 'bulk_send_cancelled',
        events: SAMPLE_VOID_EVENTS,
        canDuplicate: true,
        onReissueDraft,
      },
      'en',
    );

    const reissueBtn = findByTestId(container, 'declined-recovery-reissue-btn');
    expect(reissueBtn).not.toBeNull();
    expect(reissueBtn?.getAttribute('class')).toContain('min-h-11');
    expect(findByTestId(container, 'declined-recovery-readonly-hint')).toBeNull();

    await act(async () => {
      clickNode(reissueBtn);
    });
    expect(onReissueDraft).toHaveBeenCalledTimes(1);

    // Verify rejection displays an error alert cleanly
    const failingReissue = vi.fn(async () => {
      throw new Error('Duplicate failed due to network');
    });
    renderWith(
      {
        envelopeId: 'env-perm-2',
        envelopeTitle: 'NDA 2027',
        status: 'declined',
        signers: SAMPLE_SIGNERS,
        canDuplicate: true,
        onReissueDraft: failingReissue,
      },
      'en',
    );

    await act(async () => {
      clickNode(findByTestId(container, 'declined-recovery-reissue-btn'));
    });

    expect(failingReissue).toHaveBeenCalledTimes(1);
    expect(textOf(findByTestId(container, 'declined-recovery-error'))).toContain(
      'Duplicate failed due to network',
    );
  });
});
