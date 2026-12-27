// SPDX-License-Identifier: AGPL-3.0-only
// Unit and mounted DOM tests for Wave 45D (Slice 147, #12612):
// Bilingual signing invite presets (VI/EN), automatic placeholder fill, 375px Email/Zalo mobile preview,
// edit preservation on language toggle, deadline sync, subject length cap, and literal `$` safety.
import { act, useState } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, describe, expect, it } from 'vitest';
import { catalog } from '../src/i18n/runtime.ts';
import { fitSignZaloDraft, fitSignZaloPreviewDraft } from '../src/lib/sign-zalo-handoff.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

// Bootstrap scoped DOM before importing react-dom/client so React 19 registers event listeners cleanly.
const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const {
  INVITE_SUBJECT_MAX_CHARS,
  InviteMessagePresets,
  InviteMobilePreviewCard,
  SIGN_INVITE_PRESET_IDS,
  buildInvitePresetCopy,
  formatInviteDeadline,
} = await import('../src/components/sign/invite-message-presets.tsx');

function renderWithIntl(node: React.ReactElement, locale: 'vi' | 'en' = 'vi'): string {
  return renderToStaticMarkup(
    <IntlProvider locale={locale} timeZone="Asia/Ho_Chi_Minh" messages={catalog(locale)}>
      {node}
    </IntlProvider>,
  );
}

function byTestId(container: FakeDomNode, testId: string): FakeDomNode | null {
  return container.querySelector(`[data-testid="${testId}"]`);
}

function clickNode(node: FakeDomNode | null): void {
  expect(node).not.toBeNull();
  node!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

describe('buildInvitePresetCopy (#12612)', () => {
  it('fills docTitle, senderCompany, and deadline across all 5 presets in VI and EN with zero em dashes', () => {
    for (const lang of ['vi', 'en'] as const) {
      const expectedDate = formatInviteDeadline('2026-12-30T10:00:00.000Z', lang);
      expect(expectedDate).toBeTruthy();

      for (const presetId of SIGN_INVITE_PRESET_IDS) {
        const copy = buildInvitePresetCopy(presetId, lang, {
          docTitle: 'HD-2026-01',
          senderCompany: 'Cong ty TNHH Minh Anh',
          deadline: '2026-12-30T10:00:00.000Z',
        });

        expect(copy.subject).toContain('HD-2026-01');
        expect(copy.subject.length).toBeLessThanOrEqual(INVITE_SUBJECT_MAX_CHARS);
        expect(copy.message).toContain('HD-2026-01');
        expect(copy.message).toContain('Cong ty TNHH Minh Anh');
        expect(copy.message).toContain(expectedDate!);
        expect(copy.subject).not.toContain('{');
        expect(copy.message).not.toContain('{');
        expect(copy.subject).not.toContain('\u2014');
        expect(copy.message).not.toContain('\u2014');
      }
    }
  });

  it('caps subject length within INVITE_SUBJECT_MAX_CHARS even for 300-char document titles', () => {
    const longTitle = 'A'.repeat(300);
    for (const lang of ['vi', 'en'] as const) {
      for (const presetId of SIGN_INVITE_PRESET_IDS) {
        const copy = buildInvitePresetCopy(presetId, lang, {
          docTitle: longTitle,
          senderCompany: 'Minh Anh Co',
          deadline: '2026-12-30T10:00:00.000Z',
        });
        expect(copy.subject.length).toBeLessThanOrEqual(INVITE_SUBJECT_MAX_CHARS);
        expect(copy.subject.endsWith('...')).toBe(true);
      }
    }
  });

  it('preserves literal dollar patterns like $$ and $& in docTitle and senderCompany', () => {
    const copy = buildInvitePresetCopy('quote_signoff', 'en', {
      docTitle: 'Quote $$100 $& Package',
      senderCompany: 'Cash$$ & Co',
      deadline: '2026-12-30T10:00:00.000Z',
    });
    expect(copy.subject).toContain('Quote $$100 $& Package');
    expect(copy.message).toContain('Quote $$100 $& Package');
    expect(copy.message).toContain('Cash$$ & Co');
  });

  it('omits deadline phrasing cleanly when deadline is blank and falls back gracefully on empty metadata', () => {
    const viCopy = buildInvitePresetCopy('quote_signoff', 'vi', {
      docTitle: '',
      senderCompany: '',
      deadline: '',
    });
    expect(viCopy.subject).toContain('tài liệu cần ký');
    expect(viCopy.message).toContain('Công ty chúng tôi');
    expect(viCopy.message).not.toContain('{deadline}');
    expect(viCopy.message).not.toContain('trước ngày');

    const enCopy = buildInvitePresetCopy('nda', 'en', {
      docTitle: null,
      senderCompany: null,
      deadline: null,
    });
    expect(enCopy.subject).toContain('the document');
    expect(enCopy.message).toContain('Our company');
    expect(enCopy.message).not.toContain('{deadline}');
    expect(enCopy.message).not.toContain('by .');
  });
});

describe('InviteMessagePresets SSR & mobile preview (#12612)', () => {
  it('renders all 5 presets, 375px mobile preview card, >=44px tap targets, and AI-off hint in VI and EN', () => {
    for (const locale of ['vi', 'en'] as const) {
      const html = renderWithIntl(
        <InviteMessagePresets
          docTitle="Hợp đồng dịch vụ 2026"
          senderCompany="Công ty Minh Anh"
          recipientName="Nguyễn Văn An"
          deadline="2026-12-30T10:00:00.000Z"
          subject="Mời ký hợp đồng dịch vụ: Hợp đồng dịch vụ 2026"
          message="Chào Anh/Chị, Công ty Minh Anh gửi Hợp đồng dịch vụ 2026."
          onApply={() => undefined}
        />,
        locale,
      );

      expect(html).toContain('data-testid="sign-invite-presets-section"');
      for (const presetId of SIGN_INVITE_PRESET_IDS) {
        expect(html).toContain(`data-testid="sign-invite-presets-item-${presetId}"`);
      }
      expect(html).toContain('data-testid="sign-invite-presets-mobile-preview"');
      expect(html).toContain('max-w-[375px]');
      expect(html).toContain('min-h-11');
      expect(html).toContain('data-testid="sign-invite-presets-channel-email"');
      expect(html).toContain('data-testid="sign-invite-presets-channel-zalo"');
      expect(html).toContain('data-testid="sign-invite-presets-ai-off-hint"');
      expect(html).toContain('Công ty Minh Anh');
      expect(html).toContain('Nguyễn Văn An');
      // Never add non-Vy chat drawers or "Hỏi <name>" buttons.
      expect(html).not.toMatch(/Hỏi\s+(Ly|Uy|Dy|My|Ty)/);
    }
  });

  it('renders standalone InviteMobilePreviewCard in Zalo mode with OTP instruction and approver CTA in Email mode', () => {
    const zaloHtml = renderWithIntl(
      <InviteMobilePreviewCard
        subject="Xác nhận báo giá: BG-01"
        message="Chào Anh/Chị, mời ký duyệt báo giá BG-01."
        docTitle="BG-01"
        senderCompany="Công ty Minh Anh"
        recipientName="Nguyễn Văn An"
        requireEmailOtp
        deadline="2026-12-30T10:00:00.000Z"
        channel="zalo"
      />,
      'vi',
    );

    expect(zaloHtml).toContain('data-testid="sign-invite-presets-preview-zalo"');
    expect(zaloHtml).toContain('Kính gửi Nguyễn Văn An,');
    expect(zaloHtml).toContain('Chào Anh/Chị, mời ký duyệt báo giá BG-01.');
    expect(zaloHtml).toContain('OTP 6 chữ số');
    expect(zaloHtml).toContain('Công ty Minh Anh');

    const approverEmailHtml = renderWithIntl(
      <InviteMobilePreviewCard
        subject=""
        message=""
        docTitle="BG-01"
        senderCompany="Công ty Minh Anh"
        signerRole="approver"
        channel="email"
      />,
      'vi',
    );
    expect(approverEmailHtml).toContain('Moi duyet: BG-01');
    expect(approverEmailHtml).toContain('Xem va phe duyet tai lieu');
  });

  it('fits a 5000-char envelope message into Zalo handoff budget and caps email preview at 1000 chars', () => {
    const hugeMessage = 'X'.repeat(5000);
    const previewDraft = fitSignZaloPreviewDraft({
      envelopeTitle: 'HD-2026',
      signerName: 'Nguyen Van An',
      placeholderUrl: 'https://ludy.vn/-/sign#link',
      worstCaseUrl: `https://ludy.vn/-/sign#${'a'.repeat(64)}`,
      customNote: hugeMessage,
    });
    expect(previewDraft.fits).toBe(true);
    expect(previewDraft.length).toBeLessThanOrEqual(previewDraft.max);

    const finalDraft = fitSignZaloDraft({
      envelopeTitle: 'HD-2026',
      signerName: 'Nguyen Van An',
      signingUrl: `https://ludy.vn/-/sign#${'a'.repeat(64)}`,
      customNote: hugeMessage,
    });
    expect(finalDraft.fits).toBe(true);
    expect(finalDraft.length).toBeLessThanOrEqual(finalDraft.max);

    const emailHtml = renderWithIntl(
      <InviteMobilePreviewCard
        subject="Subject"
        message={hugeMessage}
        docTitle="HD-2026"
        channel="email"
      />,
      'vi',
    );
    expect(emailHtml).toContain('X'.repeat(1000));
    expect(emailHtml).not.toContain('X'.repeat(1001));
  });
});

describe('InviteMessagePresets DOM interactions (#12612)', () => {
  const domHarness = createScopedDomHarness();

  afterEach(async () => {
    await domHarness.teardownScopedDom();
  });

  it('applies presets in 1 click, switches VI/EN when unedited, preserves manual edits, syncs deadline, and toggles Email/Zalo', async () => {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    let setExternalDraft: ((next: { subject: string; message: string }) => void) | null = null;
    let setExternalDeadline: ((next: string | null) => void) | null = null;
    const latest = { subject: '', message: '' };

    function Harness() {
      const [subject, setSubject] = useState('');
      const [message, setMessage] = useState('');
      const [deadline, setDeadline] = useState<string | null>('2026-12-30T10:00:00.000Z');
      latest.subject = subject;
      latest.message = message;
      setExternalDraft = (next) => {
        setSubject(next.subject);
        setMessage(next.message);
      };
      setExternalDeadline = setDeadline;

      return (
        <IntlProvider locale="vi" timeZone="Asia/Ho_Chi_Minh" messages={catalog('vi')}>
          <InviteMessagePresets
            docTitle="HD-01"
            senderCompany="Minh Anh Co"
            recipientName="Tran Binh"
            deadline={deadline}
            subject={subject}
            message={message}
            onApply={(copy) => {
              setSubject(copy.subject);
              setMessage(copy.message);
            }}
          />
        </IntlProvider>
      );
    }

    await act(async () => {
      root.render(<Harness />);
    });

    // 1-click preset selection in Vietnamese (100% deterministic, zero AI calls).
    const laborBtn = byTestId(container, 'sign-invite-presets-item-labor_contract');
    await act(async () => {
      clickNode(laborBtn);
    });
    expect(latest.subject).toBe('Mời ký hợp đồng lao động: HD-01');
    expect(latest.message).toContain('Minh Anh Co');
    expect(latest.message).toContain('30/12/2026');

    // Clearing the deadline automatically refreshes the unedited preset copy so no stale date remains.
    await act(async () => {
      setExternalDeadline?.(null);
    });
    expect(latest.message).not.toContain('30/12/2026');
    expect(latest.message).not.toContain('trước ngày');

    // Switching language to EN re-applies the unedited preset in English.
    const enBtn = byTestId(container, 'sign-invite-presets-lang-en');
    await act(async () => {
      clickNode(enBtn);
    });
    expect(latest.subject).toBe('Please sign your labor contract: HD-01');
    expect(latest.message).toContain('Minh Anh Co');

    // Manually editing the message protects it from being overwritten when toggling back to VI.
    await act(async () => {
      setExternalDraft?.({
        subject: 'Custom edited subject',
        message: 'My custom edited message.',
      });
    });
    const viBtn = byTestId(container, 'sign-invite-presets-lang-vi');
    await act(async () => {
      clickNode(viBtn);
    });
    expect(latest.subject).toBe('Custom edited subject');
    expect(latest.message).toBe('My custom edited message.');

    // Switching mobile preview channel to Zalo renders the Zalo preview card with the custom note.
    expect(byTestId(container, 'sign-invite-presets-preview-email')).not.toBeNull();
    const zaloBtn = byTestId(container, 'sign-invite-presets-channel-zalo');
    await act(async () => {
      clickNode(zaloBtn);
    });
    const zaloPreview = byTestId(container, 'sign-invite-presets-preview-zalo');
    expect(zaloPreview).not.toBeNull();
    expect(byTestId(container, 'sign-invite-presets-preview-email')).toBeNull();
    expect(zaloPreview!.textContent).toContain('My custom edited message.');
  });
});
