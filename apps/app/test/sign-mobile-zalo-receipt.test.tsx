// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for eSign Wave 5 Package Q / Slice 34 (#7855):
//   - 375px mobile signing ceremony polish: PIN show/hide toggle, autoComplete="one-time-code",
//     inputMode="numeric", remaining attempts feedback, 1-tap Quick Key-Terms Preview sheet
//     (Vy sharedSummary + deterministic fallback), and preservation of ceremony-mobile-* dock & approver hiding.
//   - Post-seal Verification QR receipt via Zalo OA: buildSignZaloCompletedDraft with certificateCode & #code= URL,
//     and SignZaloHandoffPanel Verification QR card (SVG QR, Copy Link, Download QR PNG, Copy Zalo message, Inbox handoff).
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import type { PublicSignField, SignSignerRecord } from '../src/lib/sign-api.ts';
import { buildPublicVerifyUrl } from '../src/lib/sign-hash.ts';
import { buildSignZaloCompletedDraft } from '../src/lib/sign-zalo-handoff.ts';

const envId = '01900000-0000-7000-8000-000000007855';

const runtimeState = vi.hoisted(() => ({
  modules: ['kernel', 'sign', 'social', 'crm'] as string[],
  queryClient: null as unknown as QueryClient,
  navigate: vi.fn(),
}));

vi.mock('@ludy/ui/components/dialog', async (importOriginal) => {
  const { createElement } = await import('react');
  return {
    ...(await importOriginal<object>()),
    Dialog: ({ open, children }: { open?: boolean; children?: ReactNode }) => {
      if (!open) return null;
      return createElement('div', { 'data-slot': 'dialog', 'data-open': 'true' }, children);
    },
    DialogHeader: ({ children }: { children?: ReactNode }) => createElement('div', { 'data-slot': 'dialog-header' }, children),
    DialogFooter: ({ children }: { children?: ReactNode }) => createElement('div', { 'data-slot': 'dialog-footer' }, children),
    DialogTitle: ({ children }: { children?: ReactNode }) => createElement('h2', { 'data-slot': 'dialog-title' }, children),
    DialogDescription: ({ children }: { children?: ReactNode }) =>
      createElement('p', { 'data-slot': 'dialog-description' }, children),
    DialogContent: ({
      closeLabel,
      children,
      ...rest
    }: {
      closeLabel: string;
      children?: ReactNode;
      [k: string]: unknown;
    }) =>
      createElement(
        'div',
        { role: 'dialog', 'aria-modal': 'true', 'data-close-label': closeLabel, ...rest },
        children,
      ),
  };
});

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const { createElement } = await import('react');
  return {
    ...(await importOriginal<object>()),
    Link: ({ children, to, params }: { children?: ReactNode; to: string; params?: Record<string, string> }) =>
      createElement('a', { href: to.replace(/\$(\w+)/g, (_m, k: string) => params?.[k] ?? '') }, children),
    useParams: () => ({ slug: 'acme', id: envId }),
    useNavigate: () => runtimeState.navigate,
  };
});

vi.mock('../src/lib/auth.ts', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getConfig: () => ({ modules: runtimeState.modules }),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  runtimeState.queryClient = new QC({ defaultOptions: { queries: { retry: false } } });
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
    queryClient: runtimeState.queryClient,
    client: {},
    getCurrentOrg: () => 'acme',
    errorMessage: (e: unknown) => String(e),
    isStepUpRequired: () => false,
    apiFetch: vi.fn(),
    fetchFile: vi.fn(),
    uploadFiles: vi.fn(),
  };
});

const { SignZaloHandoffPanel } = await import('../src/components/sign/sign-zalo-handoff-panel.tsx');
const {
  CeremonyMobileTermsSheet,
  SignCeremonyPasscodeCard,
  SignCeremonyReadyView,
} = await import('../src/routes/sign-ceremony.tsx');

function renderLocale(node: ReactNode, locale: 'vi' | 'en' = 'vi'): string {
  return renderToStaticMarkup(
    <QueryClientProvider client={runtimeState.queryClient}>
      <IntlProvider locale={locale} timeZone="Asia/Ho_Chi_Minh" messages={catalog(locale)}>
        {node}
      </IntlProvider>
    </QueryClientProvider>,
  );
}

const BASE_FIELDS: readonly PublicSignField[] = [
  {
    id: 'field-text-1',
    fieldType: 'text',
    pageNumber: 1,
    xNorm: 0.1,
    yNorm: 0.2,
    wNorm: 0.3,
    hNorm: 0.06,
    label: 'Họ và tên',
    required: true,
  },
  {
    id: 'field-sig-1',
    fieldType: 'signature',
    pageNumber: 1,
    xNorm: 0.1,
    yNorm: 0.4,
    wNorm: 0.3,
    hNorm: 0.08,
    label: 'Chữ ký',
    required: true,
  },
];

const SIGNED_RECIPIENT: SignSignerRecord = {
  id: '01900000-0000-7000-8000-000000007856',
  routingOrder: 1,
  signerRole: 'signer',
  roleLabel: 'Bên B',
  name: 'Trần Minh Anh',
  email: 'anh@example.com',
  phone: null,
  deliveryMode: 'link',
  requireEmailOtp: false,
  status: 'signed',
  tokenLastRemindedAt: null,
  autoReminderCount: 0,
  viewedAt: '2026-12-10T01:00:00.000Z',
  signedAt: '2026-12-10T01:15:00.000Z',
  declinedAt: null,
  declineReason: null,
  otpVerifiedAt: null,
  signatureKind: 'draw',
  consentAcceptedAt: '2026-12-10T01:15:00.000Z',
  createdAt: '2026-12-10T00:00:00.000Z',
  updatedAt: '2026-12-10T01:15:00.000Z',
};

beforeEach(() => {
  runtimeState.modules = ['kernel', 'sign', 'social', 'crm'];
  runtimeState.queryClient.clear();
  runtimeState.navigate.mockReset();
});

afterEach(() => {
  runtimeState.queryClient.clear();
});

describe('Slice 34: Signer Passcode PIN ergonomics (#7855)', () => {
  it('renders numeric one-time-code input, accessible show/hide toggle with 44px target, and remaining attempts feedback', () => {
    const hiddenHtml = renderLocale(
      <SignCeremonyPasscodeCard
        passcodeHint="4 số cuối số điện thoại"
        passcodeInput="2580"
        onPasscodeInputChange={() => {}}
        passcodeError="Mã PIN chưa đúng. Còn 3 lần thử."
        passcodeLocked={false}
        passcodeRemainingAttempts={3}
        passcodeVerifying={false}
        onSubmit={() => {}}
      />,
      'vi',
    );

    expect(hiddenHtml).toContain('data-testid="sign-ceremony-passcode"');
    expect(hiddenHtml).toContain('data-testid="passcode-input"');
    expect(hiddenHtml).toContain('type="password"');
    expect(hiddenHtml).toContain('inputMode="numeric"');
    expect(hiddenHtml).toContain('autoComplete="one-time-code"');
    expect(hiddenHtml).toContain('data-testid="passcode-visibility-toggle"');
    expect(hiddenHtml).toContain('min-h-11 min-w-11');
    expect(hiddenHtml).toContain('aria-pressed="false"');
    expect(hiddenHtml).toContain('aria-label="Hiện mã PIN"');
    expect(hiddenHtml).toContain('data-testid="passcode-error"');
    expect(hiddenHtml).toContain('data-testid="passcode-remaining-attempts"');
    expect(hiddenHtml).toContain('Còn 3 lần thử');

    const shownHtml = renderLocale(
      <SignCeremonyPasscodeCard
        passcodeHint={null}
        passcodeInput="2580"
        onPasscodeInputChange={() => {}}
        passcodeError="Incorrect PIN. Please check and try again."
        passcodeLocked={false}
        passcodeRemainingAttempts={null}
        passcodeVerifying={false}
        initialShowPin={true}
        onSubmit={() => {}}
      />,
      'en',
    );

    expect(shownHtml).toContain('type="text"');
    expect(shownHtml).toContain('aria-pressed="true"');
    expect(shownHtml).toContain('aria-label="Hide PIN"');
    expect(shownHtml).toContain('Incorrect PIN. Please check and try again.');
    expect(shownHtml).not.toContain('data-testid="passcode-remaining-attempts"');
  });
});

describe('Slice 34: 1-Tap Quick Key-Terms Preview mobile sheet & dock preservation (#7855)', () => {
  const baseViewState = {
    state: 'ready' as const,
    orgName: 'Công ty TNHH Sao Mai',
    title: 'Hợp đồng dịch vụ thiết kế #34',
    message: 'Vui lòng kiểm tra tiến độ thanh toán ở trang 2.',
    signerName: 'Trần Minh Anh',
    roleLabel: 'Bên B',
    signerRole: 'signer' as const,
    expiresAt: '2027-01-15T10:00:00.000Z',
    pageCount: 3,
    fields: BASE_FIELDS,
  };

  it('renders mobile terms trigger (sm:hidden, min-h-11) while preserving ceremony-mobile-* dock and approver hiding', () => {
    const signerHtml = renderLocale(
      <SignCeremonyReadyView
        viewState={baseViewState}
        pdfBytes={null}
        loadingPdf={false}
        pdfError={null}
        viewerRenderError={null}
        pageNumber={1}
        scale={1}
        answers={{ 'field-text-1': { valueText: 'Trần Minh Anh' } }}
        consentChecked={false}
        canSubmit={false}
        submitting={false}
        submitError={null}
        declineOpen={false}
        declineReason=""
        declining={false}
        declineError={null}
        padFieldId={null}
        onPageChange={() => {}}
        onScaleChange={() => {}}
        onRenderStatusChange={() => {}}
        onJumpToNext={() => {}}
        onOpenPad={() => {}}
        onUpdateAnswer={() => {}}
        onConsentChange={() => {}}
        onSubmit={() => {}}
        onDeclineOpenChange={() => {}}
        onDeclineReasonChange={() => {}}
        onDeclineSubmit={() => {}}
      />,
      'vi',
    );

    expect(signerHtml).toContain('data-testid="ceremony-mobile-terms-btn"');
    expect(signerHtml).toContain('min-h-11 sm:hidden');
    expect(signerHtml).toContain('data-testid="ceremony-mobile-dock"');
    expect(signerHtml).toContain('data-testid="ceremony-mobile-progress"');
    expect(signerHtml).toContain('data-testid="ceremony-mobile-counter"');
    expect(signerHtml).toContain('data-testid="ceremony-mobile-next-btn"');

    const approverHtml = renderLocale(
      <SignCeremonyReadyView
        viewState={{ ...baseViewState, signerRole: 'approver', fields: [] }}
        pdfBytes={null}
        loadingPdf={false}
        pdfError={null}
        viewerRenderError={null}
        pageNumber={1}
        scale={1}
        answers={{}}
        consentChecked={false}
        canSubmit={false}
        submitting={false}
        submitError={null}
        declineOpen={false}
        declineReason=""
        declining={false}
        declineError={null}
        padFieldId={null}
        onPageChange={() => {}}
        onScaleChange={() => {}}
        onRenderStatusChange={() => {}}
        onJumpToNext={() => {}}
        onOpenPad={() => {}}
        onUpdateAnswer={() => {}}
        onConsentChange={() => {}}
        onSubmit={() => {}}
        onDeclineOpenChange={() => {}}
        onDeclineReasonChange={() => {}}
        onDeclineSubmit={() => {}}
      />,
      'vi',
    );

    expect(approverHtml).toContain('data-testid="ceremony-mobile-terms-btn"');
    expect(approverHtml).not.toContain('data-testid="ceremony-mobile-dock"');
  });

  it('renders Quick Key-Terms Preview sheet with Vy sharedSummary when present and deterministic fallback when absent', () => {
    const withVyHtml = renderLocale(
      <CeremonyMobileTermsSheet
        open={true}
        onOpenChange={() => {}}
        viewState={{
          ...baseViewState,
          sharedSummary: {
            summaryText: 'Hợp đồng thiết kế 60 triệu VND, thanh toán 2 đợt.',
            keyTerms: [
              {
                label: 'Giá trị hợp đồng',
                value: '60.000.000 VND',
                pageNumber: 2,
                quoteExcerpt: 'Tổng giá trị hợp đồng là 60.000.000 VND.',
              },
            ],
          },
        }}
        documentCount={2}
        totalPageCount={5}
        isApproverCeremony={false}
        onJumpToPage={() => {}}
      />,
      'vi',
    );

    expect(withVyHtml).toContain('data-testid="ceremony-mobile-terms-sheet"');
    expect(withVyHtml).toContain('data-testid="ceremony-mobile-terms-vy-section"');
    expect(withVyHtml).toContain('data-testid="ceremony-mobile-terms-vy-badge"');
    expect(withVyHtml).toContain('Tóm tắt bởi Vy (chỉ đọc)');
    expect(withVyHtml).toContain('60.000.000 VND');
    expect(withVyHtml).toContain('data-testid="ceremony-mobile-terms-jump-2"');
    expect(withVyHtml).toContain('data-testid="ceremony-mobile-terms-fallback"');
    expect(withVyHtml).toContain('Công ty TNHH Sao Mai');
    expect(withVyHtml).toContain('2 tài liệu · 5 trang');

    const fallbackOnlyHtml = renderLocale(
      <CeremonyMobileTermsSheet
        open={true}
        onOpenChange={() => {}}
        viewState={{ ...baseViewState, sharedSummary: null }}
        documentCount={1}
        totalPageCount={3}
        isApproverCeremony={false}
        onJumpToPage={() => {}}
      />,
      'en',
    );

    expect(fallbackOnlyHtml).toContain('data-testid="ceremony-mobile-terms-sheet"');
    expect(fallbackOnlyHtml).not.toContain('data-testid="ceremony-mobile-terms-vy-section"');
    expect(fallbackOnlyHtml).toContain('data-testid="ceremony-mobile-terms-fallback"');
    expect(fallbackOnlyHtml).toContain('Hợp đồng dịch vụ thiết kế #34');
    expect(fallbackOnlyHtml).toContain('Công ty TNHH Sao Mai');
    expect(fallbackOnlyHtml).toContain('1 document(s) · 3 page(s)');
  });
});

describe('Slice 34: Post-Seal Verification QR receipt via Zalo OA (#7855)', () => {
  it('includes certificateCode and /-/sign/verify#code= URL in buildSignZaloCompletedDraft (VI & EN)', () => {
    const verifyUrl = buildPublicVerifyUrl('CS-7855-ABCD', 'https://app.ludy.vn');
    expect(verifyUrl).toBe('https://app.ludy.vn/-/sign/verify#code=CS-7855-ABCD');

    const viDraft = buildSignZaloCompletedDraft({
      envelopeTitle: 'Hợp đồng dịch vụ 2026',
      signerName: 'Trần Minh Anh',
      sealedAtText: '10/12/2026 09:00',
      certificateCode: 'CS-7855-ABCD',
      verifyUrl,
      locale: 'vi',
    });

    expect(viDraft.fits).toBe(true);
    expect(viDraft.text).toContain('Mã chứng chỉ niêm phong: CS-7855-ABCD');
    expect(viDraft.text).toContain('https://app.ludy.vn/-/sign/verify#code=CS-7855-ABCD');
    expect(viDraft.text).not.toContain('/download');

    const enDraft = buildSignZaloCompletedDraft({
      envelopeTitle: 'Service Agreement 2026',
      signerName: 'Minh Anh',
      certificateCode: 'cs-7855-abcd',
      verifyUrl,
      locale: 'en',
    });

    expect(enDraft.fits).toBe(true);
    expect(enDraft.text).toContain('Seal certificate code: CS-7855-ABCD');
    expect(enDraft.text).toContain('https://app.ludy.vn/-/sign/verify#code=CS-7855-ABCD');
  });

  it('renders Post-Seal Verification QR card in SignZaloHandoffPanel with SVG QR, copy link, download PNG, copy message, and Zalo Inbox handoff', () => {
    const threadId = '01900000-0000-7000-8000-000000007899';
    runtimeState.queryClient.setQueryData(['conversations', 'list', { kind: 'direct', limit: 100 }], {
      conversations: [
        {
          id: threadId,
          kind: 'direct',
          status: 'open',
          channel: { provider: 'zalo_oa', displayName: 'Zalo OA Sao Mai' },
          lastMessageAt: '2026-12-10T01:20:00.000Z',
          replyWindowUntil: '2026-12-12T01:20:00.000Z',
          contact: { partyName: 'Trần Minh Anh', displayName: 'Trần Minh Anh', idTail: '9911' },
        },
      ],
    });
    runtimeState.queryClient.setQueryData(['conversations', 'get', { conversationId: threadId }], {
      conversation: {
        id: threadId,
        replyWindowUntil: '2026-12-12T01:20:00.000Z',
        contact: { partyName: 'Trần Minh Anh', displayName: 'Trần Minh Anh' },
      },
      reply: { allowed: true, reason: null },
    });

    const html = renderLocale(
      <SignZaloHandoffPanel
        envelope={{
          id: envId,
          title: 'Hợp đồng dịch vụ 2026',
          status: 'completed',
          sealStatus: 'sealed',
          certificateCode: 'CS-7855-ABCD',
          sourceKind: 'standalone',
          sourceId: null,
          expiresAt: null,
          completedAt: '2026-12-10T01:15:00.000Z',
        }}
        signers={[SIGNED_RECIPIENT]}
        canManageLinks={true}
        mintedLinks={[]}
      />,
      'vi',
    );

    expect(html).toContain('data-testid="sign-zalo-handoff"');
    expect(html).toContain('data-zalo-mode="completed"');
    expect(html).toContain('data-testid="sign-zalo-verify-qr-card"');
    expect(html).toContain('data-testid="sign-zalo-verify-qr-svg"');
    expect(html).toContain('data-testid="sign-zalo-verify-code"');
    expect(html).toContain('CS-7855-ABCD');
    expect(html).toContain('data-testid="sign-zalo-copy-verify-link-btn"');
    expect(html).toContain('data-testid="sign-zalo-download-qr-btn"');
    expect(html).toContain('data-testid="sign-zalo-copy-message-btn"');
    expect(html).toContain('data-testid="sign-zalo-open"');
    expect(html).toContain('/-/sign/verify#code=CS-7855-ABCD');
  });

  it('maintains VI/EN i18n key parity and zero em dashes for Slice 34 keys', () => {
    const ceremonyKeys = [
      'passcodeShow',
      'passcodeHide',
      'passcodeWrongFallback',
      'passcodeRemainingBadge',
      'mobileTermsButton',
      'mobileTermsTitle',
      'mobileTermsSubtitle',
      'mobileTermsVyBadge',
      'mobileTermsFallbackHeading',
      'mobileTermsTitleLabel',
      'mobileTermsSenderLabel',
      'mobileTermsRoleLabel',
      'mobileTermsSignerRoleFallback',
      'mobileTermsDeadlineLabel',
      'mobileTermsDocCountLabel',
      'mobileTermsDocCountValue',
    ] as const;

    for (const key of ceremonyKeys) {
      expect(typeof viMessages.sign.ceremony[key]).toBe('string');
      expect(typeof en.sign.ceremony[key]).toBe('string');
      expect(en.sign.ceremony[key]).not.toContain('\u2014');
    }

    const zaloKeys = [
      'verifyQrTitle',
      'verifyQrDescription',
      'verifyCodeLabel',
      'verifyQrImageAria',
      'copyVerifyLinkButton',
      'copiedVerifyLinkButton',
      'verifyLinkCopiedToast',
      'downloadQrPngButton',
      'qrDownloadedToast',
      'qrDownloadFailedToast',
      'copyZaloMessageButton',
      'copiedZaloMessageButton',
      'zaloMessageCopiedToast',
    ] as const;

    for (const key of zaloKeys) {
      expect(typeof viMessages.sign.zaloHandoff[key]).toBe('string');
      expect(typeof en.sign.zaloHandoff[key]).toBe('string');
      expect(en.sign.zaloHandoff[key]).not.toContain('\u2014');
    }
  });
});
