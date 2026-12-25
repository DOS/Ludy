// SPDX-License-Identifier: AGPL-3.0-only
// Unit and mounted DOM tests for Wave 45D (Slice 147, #12612):
// Bilingual signing invite presets (VI/EN), automatic placeholder fill, 375px mobile preview, and optional Vy tone polish.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { catalog } from '../src/i18n/runtime.ts';
import type { SignInviteDraftResult } from '@ludy/kernel-contract';
import { createScopedDomHarness, type FakeDomNode } from './fake-dom.ts';

vi.mock('../src/lib/api-base.ts', () => ({
  serverOrigin: () => 'http://localhost:8080',
  apiUrl: (path: string) => path,
  apiFetch: vi.fn(),
  apiErrorFromResponse: vi.fn(),
  retryWhileBusy: vi.fn(),
  getCurrentOrg: () => 'demo',
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: Client } = await import('@tanstack/react-query');
  return {
    queryClient: new Client({ defaultOptions: { queries: { retry: false } } }),
    errorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
    getCurrentOrg: () => 'demo',
    orpc: {},
  };
});

vi.mock('../src/lib/toast.ts', () => ({ toast: vi.fn() }));

vi.mock('../src/lib/ai-availability.ts', () => ({
  useAiAvailability: () => ({ status: 'ok', resetAt: null }),
}));

// Bootstrap scoped DOM before importing react-dom/client so React 19 registers event listeners cleanly.
const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const {
  InviteMessagePresets,
  InviteMobilePreviewCard,
  SIGN_INVITE_PRESET_IDS,
  buildInvitePresetCopy,
  formatInviteDeadline,
} = await import('../src/components/sign/invite-message-presets.tsx');

function renderWithProviders(node: React.ReactElement, locale: 'vi' | 'en' = 'vi'): string {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <IntlProvider locale={locale} timeZone="Asia/Ho_Chi_Minh" messages={catalog(locale)}>
        {node}
      </IntlProvider>
    </QueryClientProvider>,
  );
}

function byTestId(container: FakeDomNode, testId: string): FakeDomNode | null {
  return container.querySelector(`[data-testid="${testId}"]`);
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
  it('renders all 5 presets, 375px mobile preview card, >=44px tap targets, and optional Vy polish in VI and EN', () => {
    for (const locale of ['vi', 'en'] as const) {
      const html = renderWithProviders(
        <InviteMessagePresets
          envelopeId="env-1"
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
      expect(html).toContain('data-testid="sign-invite-presets-vy-polish-btn"');
      expect(html).toContain('Công ty Minh Anh');
      expect(html).toContain('Nguyễn Văn An');
      // Never add non-Vy chat drawers or "Hỏi <name>" buttons.
      expect(html).not.toMatch(/Hỏi\s+(Ly|Uy|Dy|My|Ty)/);
    }
  });

  it('renders Vy proposal surface with AI-off fallback notice when initialPolishResult has ai=off', () => {
    const fallbackResult: SignInviteDraftResult = {
      subject: 'Mời ký: Hợp đồng lao động',
      message: 'Chào bạn, vui lòng xem và ký hợp đồng lao động.',
      ai: 'off',
      tainted: true,
      tone: 'friendly',
      language: 'vi',
      passcodeBubble: null,
    };

    const html = renderWithProviders(
      <InviteMessagePresets
        envelopeId="env-1"
        docTitle="Hợp đồng lao động"
        senderCompany="Công ty Minh Anh"
        subject=""
        message=""
        initialPolishResult={fallbackResult}
        onApply={() => undefined}
      />,
      'vi',
    );

    expect(html).toContain('data-testid="sign-invite-presets-vy-proposal"');
    expect(html).toContain('data-testid="sign-invite-presets-vy-status-badge"');
    expect(html).toContain('Mời ký: Hợp đồng lao động');
  });

  it('renders standalone InviteMobilePreviewCard cleanly in Zalo mode', () => {
    const html = renderWithProviders(
      <InviteMobilePreviewCard
        subject="Xác nhận báo giá: BG-01"
        message="Chào Anh/Chị, mời ký duyệt báo giá BG-01."
        senderCompany="Công ty Minh Anh"
        deadline="2026-12-30T10:00:00.000Z"
        channel="zalo"
      />,
      'vi',
    );

    expect(html).toContain('data-testid="sign-invite-presets-preview-zalo"');
    expect(html).toContain('Xác nhận báo giá: BG-01');
    expect(html).toContain('Công ty Minh Anh');
  });
});

describe('InviteMessagePresets DOM interactions (#12612)', () => {
  const domHarness = createScopedDomHarness();

  afterEach(async () => {
    await domHarness.teardownScopedDom();
  });

  it('applies a preset in 1 click, switches VI/EN, toggles Email/Zalo preview, and applies Vy polish only on click', async () => {
    const { container } = domHarness.installScopedDom();
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
    const appliedCalls: Array<{ subject: string; message: string }> = [];
    const polishMock = vi.fn(async () => ({
      subject: 'Polished subject: HD-01',
      message: 'Polished friendly message for HD-01.',
      ai: 'used' as const,
      tainted: true as const,
      tone: 'friendly' as const,
      language: 'en' as const,
      passcodeBubble: null,
    }));

    const root = createRoot(container as unknown as Element);

    await act(async () => {
      root.render(
        <QueryClientProvider client={qc}>
          <IntlProvider locale="vi" timeZone="Asia/Ho_Chi_Minh" messages={catalog('vi')}>
            <InviteMessagePresets
              envelopeId="env-1"
              docTitle="HD-01"
              senderCompany="Minh Anh Co"
              recipientName="Tran Binh"
              deadline="2026-12-30T10:00:00.000Z"
              subject=""
              message=""
              onApply={(copy) => appliedCalls.push(copy)}
              onPolishOverride={polishMock}
            />
          </IntlProvider>
        </QueryClientProvider>,
      );
    });

    // 1-click preset selection in Vietnamese (zero AI calls).
    const laborBtn = byTestId(container, 'sign-invite-presets-item-labor_contract');
    expect(laborBtn).not.toBeNull();
    await act(async () => {
      laborBtn!.click();
    });
    expect(appliedCalls).toHaveLength(1);
    expect(appliedCalls[0]!.subject).toContain('Mời ký hợp đồng lao động: HD-01');
    expect(appliedCalls[0]!.message).toContain('Minh Anh Co');
    expect(polishMock).not.toHaveBeenCalled();

    // Switching language to EN re-applies the active preset in English.
    const enBtn = byTestId(container, 'sign-invite-presets-lang-en');
    expect(enBtn).not.toBeNull();
    await act(async () => {
      enBtn!.click();
    });
    expect(appliedCalls).toHaveLength(2);
    expect(appliedCalls[1]!.subject).toContain('Please sign your labor contract: HD-01');
    expect(appliedCalls[1]!.message).toContain('Minh Anh Co');

    // Switching mobile preview channel to Zalo renders the Zalo preview card.
    expect(byTestId(container, 'sign-invite-presets-preview-email')).not.toBeNull();
    const zaloBtn = byTestId(container, 'sign-invite-presets-channel-zalo');
    expect(zaloBtn).not.toBeNull();
    await act(async () => {
      zaloBtn!.click();
    });
    expect(byTestId(container, 'sign-invite-presets-preview-zalo')).not.toBeNull();
    expect(byTestId(container, 'sign-invite-presets-preview-email')).toBeNull();

    // Optional Vy tone polish proposes draft and applies ONLY on explicit Apply button click.
    const polishBtn = byTestId(container, 'sign-invite-presets-vy-polish-btn');
    expect(polishBtn).not.toBeNull();
    await act(async () => {
      polishBtn!.click();
    });
    expect(polishMock).toHaveBeenCalledTimes(1);
    expect(appliedCalls).toHaveLength(2); // Not auto-applied!

    const applyVyBtn = byTestId(container, 'sign-invite-presets-vy-apply-btn');
    expect(applyVyBtn).not.toBeNull();
    await act(async () => {
      applyVyBtn!.click();
    });
    expect(appliedCalls).toHaveLength(3);
    expect(appliedCalls[2]).toEqual({
      subject: 'Polished subject: HD-01',
      message: 'Polished friendly message for HD-01.',
    });

    await act(async () => {
      root.unmount();
    });
  });
});
