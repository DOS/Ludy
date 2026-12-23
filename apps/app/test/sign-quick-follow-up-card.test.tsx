// SPDX-License-Identifier: AGPL-3.0-only
// Component SSR tests for SignQuickFollowUpCard (#12009, Wave 39D Slice 115).
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it } from 'vitest';
import {
  SignQuickFollowUpCard,
  type SignQuickFollowUpCardProps,
  type SignQuickFollowUpSigner,
} from '../src/components/sign/SignQuickFollowUpCard.tsx';
import { catalog } from '../src/i18n/runtime.ts';

function renderCard(props: SignQuickFollowUpCardProps, locale: 'vi' | 'en' = 'vi'): string {
  return renderToStaticMarkup(
    <IntlProvider locale={locale} timeZone="Asia/Ho_Chi_Minh" messages={catalog(locale)}>
      <SignQuickFollowUpCard {...props} />
    </IntlProvider>,
  );
}

const MULTI_SIGNERS: readonly SignQuickFollowUpSigner[] = [
  {
    id: 's1',
    name: 'Nguyễn Văn An',
    roleLabel: 'Giám đốc',
    signerRole: 'signer',
    routingOrder: 1,
    status: 'signed',
  },
  {
    id: 's2',
    name: 'Trần Thị Bình',
    roleLabel: 'Kế toán trưởng',
    signerRole: 'signer',
    routingOrder: 2,
    status: 'pending',
  },
  {
    id: 's3',
    name: 'Lê Minh Châu',
    roleLabel: 'Đối tác',
    signerRole: 'signer',
    routingOrder: 2,
    status: 'viewed',
  },
  {
    id: 's4',
    name: 'Phạm Thu Dung',
    roleLabel: 'Pháp chế',
    signerRole: 'approver',
    routingOrder: 3,
    status: 'waiting',
  },
];

describe('SignQuickFollowUpCard', () => {
  it('renders safe Zalo group progress copy and per-signer private buttons with >=44px tap targets', () => {
    const html = renderCard({
      orgSlug: 'acme',
      envelopeId: 'env-1',
      envelopeTitle: 'Hợp đồng cung cấp dịch vụ 2026',
      status: 'in_progress',
      routingMode: 'sequential',
      sourceKind: 'manual',
      expiresAt: '2026-12-30T10:00:00.000Z',
      signers: MULTI_SIGNERS,
      canManageLinks: true,
    });

    expect(html).toContain('data-testid="sign-quick-followup-card"');
    expect(html).toContain('Nhắc ký nhanh');
    expect(html).toContain('Sao chép tiến độ cho nhóm Zalo');
    expect(html).toContain('1/4 người đã ký');
    expect(html).toContain('min-h-11');
    // Tied routingOrder=2 active signers both get private 1-to-1 buttons and current turn badges.
    expect(html).toContain('Gửi riêng cho Trần Thị Bình (không gửi vào nhóm)');
    expect(html).toContain('Gửi riêng cho Lê Minh Châu (không gửi vào nhóm)');
    // Waiting sequential signer button is disabled with clear queue label.
    expect(html).toContain('Chờ lượt ký trước hoàn tất');
    expect(html).toContain('disabled=""');
    // Zero signing link or token patterns in rendered group card.
    expect(html).not.toContain('/-/sign#');
  });

  it('shows explicit privacy notice and disables group copy on confidential hr_contract and meeting_minutes envelopes', () => {
    for (const sourceKind of ['hr_contract', 'meeting_minutes']) {
      const html = renderCard({
        orgSlug: 'acme',
        envelopeId: 'env-conf',
        envelopeTitle: 'Hợp đồng lao động',
        status: 'sent',
        routingMode: 'parallel',
        sourceKind,
        signers: MULTI_SIGNERS,
        canManageLinks: true,
      });

      expect(html).toContain('data-testid="sign-quick-followup-confidential-notice"');
      expect(html).toContain('Hồ sơ bảo mật nội bộ');
      expect(html).not.toContain('data-testid="sign-quick-followup-copy-group"');
      expect(html).not.toContain('data-testid="sign-quick-followup-group-preview"');
      expect(html).toContain('Gửi riêng cho Trần Thị Bình (không gửi vào nhóm)');
    }
  });

  it('hides the card for unauthorized users, single-signer envelopes, drafts, and completed envelopes', () => {
    const base: SignQuickFollowUpCardProps = {
      orgSlug: 'acme',
      envelopeId: 'env-2',
      envelopeTitle: 'Hợp đồng dịch vụ',
      status: 'sent',
      routingMode: 'parallel',
      sourceKind: 'manual',
      signers: MULTI_SIGNERS,
      canManageLinks: true,
    };

    expect(renderCard({ ...base, canManageLinks: false })).toBe('');
    expect(renderCard({ ...base, isEnvelopeExpired: true })).toBe('');
    expect(renderCard({ ...base, status: 'draft' })).toBe('');
    expect(renderCard({ ...base, status: 'completed' })).toBe('');
    expect(renderCard({ ...base, signers: [MULTI_SIGNERS[1]!] })).toBe('');
  });
});
