// SPDX-License-Identifier: AGPL-3.0-only
// Unit, i18n, SSR, and mounted DOM tests for Wave 50B (Slice 170, #12860):
// Completed Envelope Post-Sign Handover Checklist & Email/Zalo Composer.
import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, describe, expect, it, vi as vitest } from 'vitest';
import {
  POST_SIGN_HANDOVER_DELIVERABLE_IDS,
  buildPostSignHandoverEmail,
  buildPostSignHandoverModel,
  buildPostSignHandoverVerifyUrl,
  buildPostSignHandoverZalo,
  formatPostSignHandoverTimestamp,
  isPostSignHandoverConfidential,
  sanitizeHandoverNote,
  sanitizeHandoverText,
  type PostSignHandoverDeliverableId,
  type PostSignHandoverEnvelopeInput,
  type PostSignHandoverSignerInput,
} from '../src/features/sign/post-sign-handover.ts';
import { en } from '../src/i18n/messages/en.ts';
import { vi } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

vitest.mock('@ludy/ui/components/dialog', async () => {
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

vitest.mock('@ludy/ui/components/checkbox', async () => {
  const { createElement: h } = await import('react');
  return {
    Checkbox: ({
      checked,
      disabled,
      onCheckedChange,
      ...rest
    }: Record<string, unknown> & {
      checked?: boolean;
      disabled?: boolean;
      onCheckedChange?: (next: boolean) => void;
    }) =>
      h('button', {
        type: 'button',
        role: 'checkbox',
        disabled: Boolean(disabled),
        'aria-checked': String(Boolean(checked)),
        onClick: () => {
          if (!disabled) onCheckedChange?.(!checked);
        },
        ...rest,
      }),
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
const { PostSignHandoverModal } = await import(
  '../src/components/sign/post-sign-handover-modal.tsx'
);
await bootstrapDom.teardownScopedDom();

const valueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;

function setInputValue(node: FakeDomNode | null, nextValue: string): void {
  expect(node).not.toBeNull();
  if (node!.tagName === 'INPUT' && node!.type === '') {
    node!.type = 'text';
  }
  valueSetter.call(node!, nextValue);
  node!.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
}

function clickNode(node: FakeDomNode | null): void {
  expect(node).not.toBeNull();
  node!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

function renderWithIntl(node: ReactNode, locale: 'vi' | 'en' = 'vi'): string {
  return renderToStaticMarkup(
    <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
      {node}
    </IntlProvider>,
  );
}

const SAMPLE_SEALED_SHA = 'a1b2c3d4e5f60718293a4b5c6d7e8f90123456789abcdef0123456789abcdef0';
const SAMPLE_SOURCE_SHA = '1111222233334444555566667777888899990000aaaabbbbccccddddeeeeffff';

const SAMPLE_ENVELOPE: PostSignHandoverEnvelopeInput = {
  id: 'env-12860',
  title: 'Hợp đồng cung cấp dịch vụ kế toán 2026',
  status: 'completed',
  sourceKind: 'standalone',
  sealStatus: 'sealed',
  sealedFileId: 'file-sealed-1',
  certificateFileId: 'file-cert-1',
  certificateCode: 'LUDY-2026-0170',
  sealedSha256: SAMPLE_SEALED_SHA,
  sourceSha256: SAMPLE_SOURCE_SHA,
  completedAt: '2026-12-24T18:30:00.000Z',
  pageCount: 5,
};

const SAMPLE_SIGNERS: readonly PostSignHandoverSignerInput[] = [
  {
    id: 'signer-1',
    name: 'Nguyễn Văn An',
    roleLabel: 'Giám đốc Bên A',
    signerRole: 'signer',
    status: 'signed',
    signedAt: '2026-12-24T09:15:00.000Z',
  },
  {
    id: 'signer-2',
    name: 'Trần Thị Bình',
    roleLabel: 'Đại diện Bên B',
    signerRole: 'signer',
    status: 'signed',
    signedAt: '2026-12-24T18:25:00.000Z',
  },
  {
    id: 'signer-cc',
    name: 'Lê Minh CC',
    roleLabel: 'Lưu trữ',
    signerRole: 'cc',
    status: 'signed',
  },
  {
    id: 'signer-approver',
    name: 'Phạm Quang Duyệt',
    roleLabel: 'Pháp chế phê duyệt',
    signerRole: 'approver',
    status: 'signed',
  },
];

describe('Wave 50B post-sign-handover pure helpers (#12860)', () => {
  it('identifies confidential hr_contract and meeting_minutes source kinds strictly', () => {
    expect(isPostSignHandoverConfidential('hr_contract')).toBe(true);
    expect(isPostSignHandoverConfidential('meeting_minutes')).toBe(true);
    expect(isPostSignHandoverConfidential('standalone')).toBe(false);
    expect(isPostSignHandoverConfidential('crm_quote')).toBe(false);
    expect(isPostSignHandoverConfidential(null)).toBe(false);
  });

  it('formats ISO timestamps in ICT (Asia/Ho_Chi_Minh, GMT+7) including UTC date rollover', () => {
    // 2026-12-24T18:30:00Z -> 25/12/2026 01:30 (GMT+7)
    expect(formatPostSignHandoverTimestamp('2026-12-24T18:30:00.000Z', 'vi')).toBe(
      '25/12/2026 01:30 (GMT+7)',
    );
    expect(formatPostSignHandoverTimestamp('2026-12-24T18:30:00.000Z', 'en')).toBe(
      '25/12/2026 01:30 (GMT+7)',
    );
    expect(formatPostSignHandoverTimestamp('', 'vi')).toBeNull();
    expect(formatPostSignHandoverTimestamp('invalid-date', 'en')).toBeNull();
  });

  it('neutralizes untrusted text by stripping control chars, braces, em/en dashes, and secrets', () => {
    const hostile =
      'Hợp đồng\u0000 {tên} \u2014 https://app.ludy.vn/-/sign?token=secret123 otp: 987654';
    const cleaned = sanitizeHandoverText(hostile);
    expect(cleaned).not.toContain('\u0000');
    expect(cleaned).not.toContain('{');
    expect(cleaned).not.toContain('}');
    expect(cleaned).not.toContain('\u2014');
    expect(cleaned).not.toContain('secret123');
    expect(cleaned).not.toContain('987654');

    const note = sanitizeHandoverNote('Line 1 \u2014 note\r\n\r\nLine 2\u200b {var}');
    expect(note).toBe('Line 1 - note\nLine 2 var');
  });

  it('builds safe http(s) public verify URLs and rejects hostile origins', () => {
    expect(
      buildPostSignHandoverVerifyUrl('https://app.ludy.vn', SAMPLE_SEALED_SHA, 'LUDY-2026-0170'),
    ).toBe(`https://app.ludy.vn/-/sign/verify#sha256=${SAMPLE_SEALED_SHA}`);
    expect(
      buildPostSignHandoverVerifyUrl('https://app.ludy.vn', null, 'LUDY-2026-0170'),
    ).toBe('https://app.ludy.vn/-/sign/verify#code=LUDY-2026-0170');
    expect(
      buildPostSignHandoverVerifyUrl('javascript:alert(1)', SAMPLE_SEALED_SHA, 'LUDY-2026-0170'),
    ).toBeNull();
    expect(
      buildPostSignHandoverVerifyUrl('data:text/html,hi', null, 'LUDY-2026-0170'),
    ).toBeNull();
  });

  it('builds a 5-item deliverables checklist with accurate ready counts', () => {
    const readyModel = buildPostSignHandoverModel({
      envelope: SAMPLE_ENVELOPE,
      signers: SAMPLE_SIGNERS,
      orgName: 'Công ty TNHH Minh Khang',
      origin: 'https://app.ludy.vn',
      locale: 'vi',
    });

    expect(readyModel.totalCount).toBe(POST_SIGN_HANDOVER_DELIVERABLE_IDS.length);
    expect(readyModel.readyCount).toBe(5);
    expect(readyModel.isConfidential).toBe(false);
    expect(readyModel.isSealed).toBe(true);
    expect(readyModel.shortSha256).toBe('a1b2c3d4e5f6');
    expect(readyModel.signedParties).toEqual(['Nguyễn Văn An', 'Trần Thị Bình']);

    for (const unsealedStatus of ['pending', 'failed', null] as const) {
      const unsealedModel = buildPostSignHandoverModel({
        envelope: {
          id: `env-${String(unsealedStatus)}`,
          title: 'Unsealed completed doc',
          status: 'completed',
          sourceKind: 'standalone',
          sealStatus: unsealedStatus,
          sealedFileId: null,
          certificateFileId: null,
          certificateCode: null,
          sealedSha256: null,
          sourceSha256: SAMPLE_SOURCE_SHA,
        },
        origin: 'https://app.ludy.vn',
        locale: 'en',
      });
      const expectedStatus = unsealedStatus === 'failed' ? 'failed' : 'pending';
      expect(unsealedModel.readyCount).toBe(1); // Only A4 filing cover sheet is ready
      expect(unsealedModel.documentSha256).toBeNull();
      expect(unsealedModel.verifyUrl).toBeNull();
      expect(unsealedModel.deliverables.find((d) => d.id === 'signed_pdf')?.status).toBe(
        expectedStatus,
      );
      expect(unsealedModel.deliverables.find((d) => d.id === 'sha256_seal')?.status).toBe(
        expectedStatus,
      );
      expect(unsealedModel.deliverables.find((d) => d.id === 'public_verify_url')?.status).toBe(
        expectedStatus,
      );

      const unsealedZaloEn = buildPostSignHandoverZalo(unsealedModel, { locale: 'en' });
      expect(unsealedZaloEn.text).not.toContain('fully signed and sealed');
      expect(unsealedZaloEn.text).not.toContain('Audit Certificate are ready');
      expect(unsealedZaloEn.text).not.toContain(SAMPLE_SOURCE_SHA.slice(0, 12));

      const unsealedZaloVi = buildPostSignHandoverZalo(unsealedModel, { locale: 'vi' });
      expect(unsealedZaloVi.text).not.toContain('hoàn tất ký và niêm phong');
      expect(unsealedZaloVi.text).not.toContain('Chứng chỉ kiểm toán đã sẵn sàng');
    }

    // external_archived envelopes have no sealing or certificate workflow
    const archivedModel = buildPostSignHandoverModel({
      envelope: {
        id: 'env-ext-archived',
        title: 'Hợp đồng ký giấy lưu trữ 2026',
        status: 'completed',
        sourceKind: 'external_archived',
        sealStatus: null,
        sealedFileId: null,
        certificateFileId: null,
        certificateCode: null,
        sealedSha256: null,
        sourceSha256: SAMPLE_SOURCE_SHA,
      },
      origin: 'https://app.ludy.vn',
      locale: 'vi',
    });
    expect(archivedModel.isExternalArchived).toBe(true);
    expect(archivedModel.isSealed).toBe(false);
    expect(archivedModel.readyCount).toBe(1);
    expect(archivedModel.deliverables.find((d) => d.id === 'signed_pdf')?.status).toBe(
      'not_applicable',
    );
    expect(archivedModel.deliverables.find((d) => d.id === 'sha256_seal')?.status).toBe(
      'not_applicable',
    );
    expect(archivedModel.deliverables.find((d) => d.id === 'audit_certificate')?.status).toBe(
      'not_applicable',
    );
    expect(archivedModel.deliverables.find((d) => d.id === 'public_verify_url')?.status).toBe(
      'not_applicable',
    );
    const archivedZalo = buildPostSignHandoverZalo(archivedModel, { locale: 'vi' });
    expect(archivedZalo.text).toContain('đã được lưu trữ');
    expect(archivedZalo.text).not.toContain('niêm phong');
    expect(archivedZalo.text).not.toContain('Chứng chỉ kiểm toán');
  });

  it('composes formal VI and EN handover emails with selected deliverables and zero em/en dashes', () => {
    const model = buildPostSignHandoverModel({
      envelope: SAMPLE_ENVELOPE,
      signers: SAMPLE_SIGNERS,
      orgName: 'Công ty TNHH Minh Khang',
      origin: 'https://app.ludy.vn',
      locale: 'vi',
    });

    const selected = new Set<PostSignHandoverDeliverableId>([
      'signed_pdf',
      'public_verify_url',
    ]);

    const viEmail = buildPostSignHandoverEmail(model, {
      locale: 'vi',
      recipientName: 'Chị Lan',
      customNote: 'Đã gửi kèm hóa đơn GTGT.',
      selectedDeliverables: selected,
    });
    expect(viEmail.subject).toContain('Bàn giao hồ sơ đã hoàn tất ký:');
    expect(viEmail.subject).toContain('[LUDY-2026-0170]');
    expect(viEmail.body).toContain('Kính gửi Chị Lan,');
    expect(viEmail.body).toContain('25/12/2026 01:30 (GMT+7)');
    expect(viEmail.body).toContain('Bản PDF đã hoàn tất ký và niêm phong');
    expect(viEmail.body).toContain('Liên kết xác thực công khai:');
    expect(viEmail.body).not.toContain('Phiếu lưu hồ sơ giấy khổ A4');
    expect(viEmail.body).toContain('Đã gửi kèm hóa đơn GTGT.');
    expect(viEmail.fullText).not.toMatch(/[\u2013\u2014]/);

    const enEmail = buildPostSignHandoverEmail(model, {
      locale: 'en',
      recipientName: 'Ms. Lan',
      customNote: 'VAT invoice attached.',
      selectedDeliverables: selected,
    });
    expect(enEmail.subject).toContain('Handover of completed document:');
    expect(enEmail.body).toContain('Dear Ms. Lan,');
    expect(enEmail.body).toContain('Signed & sealed PDF copy');
    expect(enEmail.body).toContain('Public verification link:');
    expect(enEmail.body).not.toContain('A4 Physical Filing Cover Sheet');
    expect(enEmail.fullText).not.toMatch(/[\u2013\u2014]/);
  });

  it('strictly excludes hr_contract and meeting_minutes details from Zalo copy by default', () => {
    for (const confidentialKind of ['hr_contract', 'meeting_minutes'] as const) {
      const confidentialModel = buildPostSignHandoverModel({
        envelope: {
          ...SAMPLE_ENVELOPE,
          sourceKind: confidentialKind,
          title: 'Hợp đồng lao động lương 85 triệu - Nguyễn Văn A',
        },
        signers: SAMPLE_SIGNERS,
        orgName: 'Công ty TNHH Minh Khang',
        origin: 'https://app.ludy.vn',
        locale: 'vi',
      });

      expect(confidentialModel.isConfidential).toBe(true);

      const viZalo = buildPostSignHandoverZalo(confidentialModel, {
        locale: 'vi',
        recipientName: 'Anh An',
        customNote: 'Lương thưởng quý 4 rất nhạy cảm',
      });
      expect(viZalo.confidentialRedacted).toBe(true);
      expect(viZalo.fits).toBe(true);
      expect(viZalo.text).not.toContain('85 triệu');
      expect(viZalo.text).not.toContain('LUDY-2026-0170');
      expect(viZalo.text).not.toContain('a1b2c3d4e5f6');
      expect(viZalo.text).not.toContain('verify#sha256');
      expect(viZalo.text).not.toContain('nhạy cảm');
      expect(viZalo.text).not.toMatch(/[\u2013\u2014]/);

      const enZalo = buildPostSignHandoverZalo(confidentialModel, {
        locale: 'en',
        recipientName: 'Mr. An',
        customNote: 'Sensitive compensation note',
      });
      expect(enZalo.confidentialRedacted).toBe(true);
      expect(enZalo.text).toContain('confidential document');
      expect(enZalo.text).not.toContain('85 triệu');
      expect(enZalo.text).not.toContain('Sensitive compensation note');
      expect(enZalo.text).not.toMatch(/[\u2013\u2014]/);
    }

    // Standard non-confidential envelope includes details in Zalo copy
    const standardModel = buildPostSignHandoverModel({
      envelope: SAMPLE_ENVELOPE,
      signers: SAMPLE_SIGNERS,
      orgName: 'Công ty TNHH Minh Khang',
      origin: 'https://app.ludy.vn',
      locale: 'vi',
    });
    const standardZalo = buildPostSignHandoverZalo(standardModel, {
      locale: 'vi',
      recipientName: 'Chị Lan',
    });
    expect(standardZalo.confidentialRedacted).toBe(false);
    expect(standardZalo.fits).toBe(true);
    expect(standardZalo.text).toContain(SAMPLE_ENVELOPE.title);
    expect(standardZalo.text).toContain('LUDY-2026-0170');
    expect(standardZalo.text).toContain('a1b2c3d4e5f6');
    expect(standardZalo.text).not.toMatch(/[\u2013\u2014]/);
  });
});

describe('Wave 50B postSignHandover i18n parity & hygiene (#12860)', () => {
  it('maintains exact EN/VI key parity, <= 140 chars per value, and zero em/en dashes', () => {
    const enKeys = Object.keys(en.sign.postSignHandover).sort();
    const viKeys = Object.keys(vi.sign.postSignHandover).sort();
    expect(viKeys).toEqual(enKeys);
    expect(enKeys.length).toBeGreaterThan(20);

    for (const key of enKeys) {
      const enVal = en.sign.postSignHandover[key as keyof typeof en.sign.postSignHandover];
      const viVal = vi.sign.postSignHandover[key as keyof typeof vi.sign.postSignHandover];
      expect(enVal.trim().length).toBeGreaterThan(0);
      expect(viVal.trim().length).toBeGreaterThan(0);
      expect(enVal.length).toBeLessThanOrEqual(140);
      expect(viVal.length).toBeLessThanOrEqual(140);
      expect(enVal).not.toMatch(/[\u2013\u2014]/);
      expect(viVal).not.toMatch(/[\u2013\u2014]/);
    }
  });
});

describe('Wave 50B PostSignHandoverModal SSR & DOM interactions (#12860)', () => {
  let activeDom: ReturnType<typeof createScopedDomHarness> | null = null;
  let activeRoot: ReturnType<typeof createRoot> | null = null;

  afterEach(async () => {
    if (activeRoot) {
      await act(async () => {
        activeRoot!.unmount();
      });
      activeRoot = null;
    }
    if (activeDom) {
      await activeDom.teardownScopedDom();
      activeDom = null;
    }
  });

  it('renders nothing when closed and renders accessible mobile-safe markup when open', () => {
    const closedHtml = renderWithIntl(
      <PostSignHandoverModal
        open={false}
        onOpenChange={() => {}}
        envelope={SAMPLE_ENVELOPE}
        signers={SAMPLE_SIGNERS}
        origin="https://app.ludy.vn"
      />,
      'vi',
    );
    expect(closedHtml).toBe('');

    const openViHtml = renderWithIntl(
      <PostSignHandoverModal
        open={true}
        onOpenChange={() => {}}
        envelope={SAMPLE_ENVELOPE}
        signers={SAMPLE_SIGNERS}
        orgName="Công ty TNHH Minh Khang"
        origin="https://app.ludy.vn"
      />,
      'vi',
    );
    expect(openViHtml).toContain('data-testid="sign-post-sign-handover-modal"');
    expect(openViHtml).toContain('min-h-11');
    expect(openViHtml).toContain('[overflow-wrap:anywhere]');
    expect(openViHtml).toContain('5/5 sẵn sàng');
    expect(openViHtml).not.toContain('sign-post-sign-handover-zalo-confidential-alert');

    const confidentialHtml = renderWithIntl(
      <PostSignHandoverModal
        open={true}
        onOpenChange={() => {}}
        envelope={{ ...SAMPLE_ENVELOPE, sourceKind: 'hr_contract' }}
        signers={SAMPLE_SIGNERS}
        origin="https://app.ludy.vn"
      />,
      'en',
    );
    expect(confidentialHtml).toContain('sign-post-sign-handover-zalo-confidential-alert');
    expect(confidentialHtml).toContain('Confidential document guard active');
  });

  it('handles language toggle, inputs, checklist toggle, and 1-click Copy Email / Zalo / Verify URL', async () => {
    activeDom = createScopedDomHarness();
    activeDom.installScopedDom();
    const container = document.createElement('div');
    document.body.appendChild(container);
    activeRoot = createRoot(container);

    const copiedTexts: string[] = [];
    const onCopyText = vitest.fn((text: string) => {
      copiedTexts.push(text);
      return true;
    });

    await act(async () => {
      activeRoot!.render(
        <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
          <PostSignHandoverModal
            open={true}
            onOpenChange={() => {}}
            envelope={SAMPLE_ENVELOPE}
            signers={SAMPLE_SIGNERS}
            orgName="Công ty TNHH Minh Khang"
            origin="https://app.ludy.vn"
            onCopyText={onCopyText}
          />
        </IntlProvider>,
      );
    });

    const rootNode = container as unknown as FakeDomNode;

    // Update recipient and note
    await act(async () => {
      setInputValue(
        rootNode.querySelector('[data-testid="sign-post-sign-handover-recipient-input"]'),
        'Chị Lan',
      );
      setInputValue(
        rootNode.querySelector('[data-testid="sign-post-sign-handover-note-input"]'),
        'Kèm hóa đơn GTGT',
      );
    });

    // Uncheck A4 filing cover sheet from email deliverables
    await act(async () => {
      clickNode(
        rootNode.querySelector(
          '[data-testid="sign-post-sign-handover-checkbox-filing_cover_sheet"]',
        ),
      );
    });

    // Copy VI Email
    await act(async () => {
      clickNode(
        rootNode.querySelector('[data-testid="sign-post-sign-handover-copy-email-btn"]'),
      );
    });
    expect(copiedTexts[0]).toContain('Kính gửi Chị Lan,');
    expect(copiedTexts[0]).toContain('Kèm hóa đơn GTGT');
    expect(copiedTexts[0]).not.toContain('Phiếu lưu hồ sơ giấy khổ A4');
    expect(
      rootNode.querySelector('[data-testid="sign-post-sign-handover-status"]')?.textContent,
    ).toContain('Đã sao chép nội dung Email bàn giao.');

    // Switch language to English and copy Zalo
    await act(async () => {
      clickNode(rootNode.querySelector('[data-testid="sign-post-sign-handover-lang-en"]'));
    });
    await act(async () => {
      clickNode(
        rootNode.querySelector('[data-testid="sign-post-sign-handover-copy-zalo-btn"]'),
      );
    });
    expect(copiedTexts[1]).toContain('Hi Chị Lan,');
    expect(copiedTexts[1]).toContain('fully signed and sealed');

    // Copy Verify URL
    await act(async () => {
      clickNode(
        rootNode.querySelector('[data-testid="sign-post-sign-handover-copy-verify-btn"]'),
      );
    });
    expect(copiedTexts[2]).toBe(
      `https://app.ludy.vn/-/sign/verify#sha256=${SAMPLE_SEALED_SHA}`,
    );
  });

  it('copies only the redacted generic Zalo notice for confidential meeting_minutes envelopes', async () => {
    activeDom = createScopedDomHarness();
    activeDom.installScopedDom();
    const container = document.createElement('div');
    document.body.appendChild(container);
    activeRoot = createRoot(container);

    const copiedTexts: string[] = [];
    const onCopyText = vitest.fn((text: string) => {
      copiedTexts.push(text);
      return true;
    });

    await act(async () => {
      activeRoot!.render(
        <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
          <PostSignHandoverModal
            open={true}
            onOpenChange={() => {}}
            envelope={{
              ...SAMPLE_ENVELOPE,
              sourceKind: 'meeting_minutes',
              title: 'Biên bản họp HĐQT mật Q4/2026',
            }}
            signers={SAMPLE_SIGNERS}
            origin="https://app.ludy.vn"
            onCopyText={onCopyText}
          />
        </IntlProvider>,
      );
    });

    const rootNode = container as unknown as FakeDomNode;
    expect(
      rootNode.querySelector('[data-testid="sign-post-sign-handover-zalo-confidential-alert"]'),
    ).not.toBeNull();

    await act(async () => {
      clickNode(
        rootNode.querySelector('[data-testid="sign-post-sign-handover-copy-zalo-btn"]'),
      );
    });
    expect(copiedTexts[0]).toContain('Hồ sơ bảo mật');
    expect(copiedTexts[0]).not.toContain('Biên bản họp HĐQT mật');
    expect(copiedTexts[0]).not.toContain('LUDY-2026-0170');
  });
});
