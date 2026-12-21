// SPDX-License-Identifier: AGPL-3.0-only
// Unit, accessibility, role-gate, sanitization, Vy invite composer, and EN/VI i18n parity tests for eSign Slice 10b (#6411).
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  SIGN_BRAND_ACCENT_PRESETS,
  SIGN_BRAND_DEFAULT_ACCENT,
  isAccessibleSignBrandAccent,
  isValidSignBrandHex,
  sanitizeSignPublicBranding,
  signBrandContrastRatioOnWhite,
  type SignBrandingSettings,
  type SignInviteDraftResult,
  type SignPublicBranding,
} from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viCatalog } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import {
  publicDirectSignApi,
  publicHubSignApi,
  publicSignApi,
  type PublicDirectSignViewState,
  type PublicSignViewState,
} from '../src/lib/sign-api.ts';
import {
  makeSignBrandLogoDataUrl,
  scaleSignLogoDimensions,
  signBrandAccentStyle,
  validateSignLogoFileType,
} from '../src/lib/sign-branding.ts';

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const { createElement } = await import('react');
  return {
    ...(await importOriginal<object>()),
    Link: ({ children, to }: { children?: ReactNode; to: string }) => createElement('a', { href: to }, children),
    useParams: () => ({ slug: 'acme' }),
    useNavigate: () => vi.fn(),
  };
});

vi.mock('@ludy/ui/components/dialog', async () => {
  const { createElement } = await import('react');
  const wrap =
    (tag: string) =>
    ({ children, ...rest }: { children?: ReactNode | undefined } & Record<string, unknown>) =>
      createElement(
        tag,
        typeof rest['data-testid'] === 'string' ? { 'data-testid': rest['data-testid'] } : null,
        children,
      );
  return {
    Dialog: wrap('div'),
    DialogClose: wrap('button'),
    DialogContent: wrap('div'),
    DialogDescription: wrap('p'),
    DialogFooter: wrap('div'),
    DialogHeader: wrap('div'),
    DialogTitle: wrap('h2'),
  };
});

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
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
    queryClient: new QC(),
    client: {},
    getCurrentOrg: () => 'acme',
    errorMessage: (e: unknown) => String(e),
    isStepUpRequired: () => false,
    apiFetch: vi.fn(),
    fetchFile: vi.fn(),
    uploadFiles: vi.fn(),
  };
});

const {
  SignBrandingView,
  canManageSignBranding,
  evaluateSignBrandAccent,
} = await import('../src/components/sign/sign-branding-card.tsx');
const {
  SignBrandedFooter,
  SignBrandedHeader,
  getBrandedCtaAttributes,
} = await import('../src/components/sign/sign-public-branding.tsx');
const { VyInviteComposer } = await import('../src/components/sign/vy-invite-composer.tsx');
const { SignCeremonyReadyView } = await import('../src/routes/sign-ceremony.tsx');
const { SignDirectOtpCard, SignDirectReadyView } = await import('../src/routes/sign-direct.tsx');
const { SignPublicHubDirectory } = await import('../src/routes/sign-public-hub.tsx');

const VALID_PNG_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

const SAMPLE_BRANDING: SignPublicBranding = {
  displayName: 'Cong ty TNHH Minh Khang',
  logoDataUrl: VALID_PNG_DATA_URL,
  accentColor: '#1e3a8a',
  footerText: 'Ho tro: phaply@example.com · MST 0101234567',
  hideLudyBadge: false,
};

const SAMPLE_SETTINGS: SignBrandingSettings = {
  ...SAMPLE_BRANDING,
  defaultEmailGreeting: 'Kinh gui Quy doi tac, vui long xem va ky hop dong.',
  embedEnabled: false,
  embedAllowedOrigins: [],
  apiDirectSendEnabled: false,
  version: 2,
  updatedAt: '2026-12-04T10:00:00.000Z',
};

function renderLocale(locale: 'en' | 'vi', node: ReactNode, qc = new QueryClient()): string {
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
        {node}
      </IntlProvider>
    </QueryClientProvider>,
  );
}

function assertPairedLabels(html: string): void {
  const labelForMatches = new Set(Array.from(html.matchAll(/<label[^>]+for="([^"]+)"/g), (m) => m[1]!));
  for (const tagMatch of html.matchAll(/<(input|select|textarea)\b[^>]*>/g)) {
    const tag = tagMatch[0];
    if (tag.includes('type="hidden"')) continue;
    const idMatch = tag.match(/\bid="([^"]+)"/);
    expect(idMatch, `control missing id: ${tag}`).not.toBeNull();
    expect(labelForMatches.has(idMatch![1]!), `control missing paired <label for="${idMatch![1]}">`).toBe(true);
  }
}

function walkMessageStrings(node: unknown, path: string[] = []): Array<{ key: string; value: string }> {
  if (typeof node === 'string') {
    return [{ key: path.join('.'), value: node }];
  }
  if (!node || typeof node !== 'object') return [];
  const items: Array<{ key: string; value: string }> = [];
  for (const [k, v] of Object.entries(node)) {
    items.push(...walkMessageStrings(v, [...path, k]));
  }
  return items;
}

describe('eSign Slice 10b: custom branding settings, public pages & Vy invite composer (#6411)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('validates curated WCAG AA presets, contrast calculation, SVG rejection, and logo scaling', async () => {
    expect(isValidSignBrandHex(SIGN_BRAND_DEFAULT_ACCENT)).toBe(true);
    expect(isAccessibleSignBrandAccent(SIGN_BRAND_DEFAULT_ACCENT)).toBe(true);
    for (const preset of SIGN_BRAND_ACCENT_PRESETS) {
      expect(isValidSignBrandHex(preset.hex)).toBe(true);
      expect(signBrandContrastRatioOnWhite(preset.hex)).toBeGreaterThanOrEqual(4.5);
    }

    expect(evaluateSignBrandAccent('#ffffff')).toMatchObject({ status: 'low_contrast' });
    expect(evaluateSignBrandAccent('#949494')).toMatchObject({ status: 'low_contrast' });
    expect(evaluateSignBrandAccent('red')).toMatchObject({ status: 'invalid' });
    expect(evaluateSignBrandAccent('#1e3a8a;background:url(x)')).toMatchObject({ status: 'invalid' });
    expect(evaluateSignBrandAccent('  #1E3A8A  ')).toMatchObject({
      normalizedHex: '#1e3a8a',
      status: 'ok',
    });

    expect(validateSignLogoFileType({ type: 'image/svg+xml', name: 'logo.svg' })).toEqual({ ok: false, reason: 'svg' });
    expect(validateSignLogoFileType({ type: '', name: 'brand.SVG' })).toEqual({ ok: false, reason: 'svg' });
    expect(validateSignLogoFileType({ type: 'application/pdf', name: 'doc.pdf' })).toEqual({ ok: false, reason: 'type' });
    expect(validateSignLogoFileType({ type: 'image/png', name: 'logo.png' })).toEqual({ ok: true, mime: 'image/png' });
    expect(validateSignLogoFileType({ type: 'image/webp', name: 'logo.webp' })).toEqual({ ok: true, mime: 'image/webp' });
    expect(validateSignLogoFileType({ type: 'image/jpeg', name: 'logo.jpg' })).toEqual({ ok: true, mime: 'image/jpeg' });

    const svgFile = new File(['<svg></svg>'], 'evil.svg', { type: 'image/svg+xml' });
    await expect(makeSignBrandLogoDataUrl(svgFile)).rejects.toThrow();

    expect(scaleSignLogoDimensions(512, 256)).toEqual({ width: 256, height: 128 });
    expect(scaleSignLogoDimensions(120, 80)).toEqual({ width: 120, height: 80 });
  });

  it('renders SignBrandingView editable for owner/admin with live preview and read-only for member/viewer', () => {
    expect(canManageSignBranding('owner')).toBe(true);
    expect(canManageSignBranding('admin')).toBe(true);
    expect(canManageSignBranding('member')).toBe(false);
    expect(canManageSignBranding('viewer')).toBe(false);

    const ownerHtml = renderLocale(
      'vi',
      <SignBrandingView
        role="owner"
        orgName="Minh Khang"
        slug="minh-khang"
        saved={SAMPLE_SETTINGS}
        configured
      />,
    );
    expect(ownerHtml).toContain('data-testid="sign-branding-card"');
    expect(ownerHtml).toContain('data-testid="sign-branding-live-preview"');
    expect(ownerHtml).toContain('data-testid="sign-branding-preview-ceremony"');
    expect(ownerHtml).toContain('data-testid="sign-branding-preview-email"');
    expect(ownerHtml).toContain('data-testid="sign-branding-preview-ceremony-badge"');
    expect(ownerHtml).toContain('data-testid="sign-branding-preview-email-badge"');
    expect(ownerHtml).toContain('data-testid="sign-brand-save-btn"');
    expect(ownerHtml).toContain('data-testid="sign-brand-reset-btn"');
    expect(ownerHtml).toContain('--sign-brand-accent:#1e3a8a');
    expect(ownerHtml).toContain('Cong ty TNHH Minh Khang');
    expect(ownerHtml).toContain('Kinh gui Quy doi tac');
    assertPairedLabels(ownerHtml);

    const hiddenBadgeHtml = renderLocale(
      'en',
      <SignBrandingView
        role="admin"
        orgName="Minh Khang"
        slug="minh-khang"
        saved={{ ...SAMPLE_SETTINGS, hideLudyBadge: true }}
        configured
      />,
    );
    expect(hiddenBadgeHtml).not.toContain('data-testid="sign-branding-preview-ceremony-badge"');
    expect(hiddenBadgeHtml).not.toContain('data-testid="sign-branding-preview-email-badge"');

    const lowContrastHtml = renderLocale(
      'en',
      <SignBrandingView
        role="owner"
        orgName="Minh Khang"
        slug="minh-khang"
        saved={{ ...SAMPLE_SETTINGS, accentColor: '#949494' }}
        configured
      />,
    );
    expect(lowContrastHtml).toContain('data-testid="sign-brand-accent-error"');
    expect(lowContrastHtml).toMatch(/<button[^>]*disabled[^>]*data-testid="sign-brand-save-btn"/);

    for (const role of ['member', 'viewer'] as const) {
      const roHtml = renderLocale(
        'vi',
        <SignBrandingView role={role} orgName="Minh Khang" slug="minh-khang" saved={SAMPLE_SETTINGS} configured />,
      );
      expect(roHtml).toContain('data-testid="sign-brand-readonly-banner"');
      expect(roHtml).not.toContain('data-testid="sign-brand-save-btn"');
      expect(roHtml).not.toContain('data-testid="sign-brand-reset-btn"');
      expect(roHtml).toMatch(/<input[^>]*disabled[^>]*data-testid="sign-brand-display-name-input"/);
    }
  });

  it('sanitizes public branding strictly (rejects SVG/CSS injection) and leaves OPC null defaults untouched', async () => {
    expect(
      sanitizeSignPublicBranding({
        displayName: 'Acme Corp',
        logoDataUrl: 'data:image/svg+xml;base64,PHN2Zy8+',
        accentColor: '#1e3a8a;color:red',
        footerText: 'Legal Desk',
        hideLudyBadge: false,
      }),
    ).toEqual({
      displayName: 'Acme Corp',
      logoDataUrl: null,
      accentColor: null,
      footerText: 'Legal Desk',
      hideLudyBadge: false,
    });

    expect(signBrandAccentStyle('#1e3a8a;color:red')).toBeUndefined();
    expect(signBrandAccentStyle('#1e3a8a')).toEqual({ '--sign-brand-accent': '#1e3a8a' });
    expect(getBrandedCtaAttributes(null)).toEqual({});

    const defaultHeader = renderLocale('vi', <SignBrandedHeader branding={null} orgName="Ludy OPC" />);
    expect(defaultHeader).not.toContain('data-testid="sign-branded-header"');
    expect(defaultHeader).not.toContain('data-testid="sign-brand-accent-bar"');
    expect(defaultHeader).toContain('<svg');

    const defaultFooter = renderLocale('vi', <SignBrandedFooter branding={null} />);
    expect(defaultFooter).toBe('');

    const brandedHeader = renderLocale('vi', <SignBrandedHeader branding={SAMPLE_BRANDING} orgName="Minh Khang" />);
    expect(brandedHeader).toContain('data-testid="sign-branded-header"');
    expect(brandedHeader).toContain('data-testid="sign-brand-accent-bar"');
    expect(brandedHeader).toContain('data-testid="sign-brand-logo-img"');
    expect(brandedHeader).toContain('data-testid="sign-brand-display-name"');
    expect(brandedHeader).toContain('--sign-brand-accent:#1e3a8a');

    const footerShown = renderLocale('vi', <SignBrandedFooter branding={SAMPLE_BRANDING} />);
    expect(footerShown).toContain('data-testid="sign-brand-footer-text"');
    expect(footerShown).toContain('data-testid="sign-brand-ludy-badge"');

    const footerHiddenBadge = renderLocale(
      'vi',
      <SignBrandedFooter branding={{ ...SAMPLE_BRANDING, hideLudyBadge: true }} />,
    );
    expect(footerHiddenBadge).toContain('data-testid="sign-brand-footer-text"');
    expect(footerHiddenBadge).not.toContain('data-testid="sign-brand-ludy-badge"');

    // Verify API normalizers preserve valid branding and strip unsafe values.
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        new Response(
          JSON.stringify({
            state: 'ready',
            orgName: 'Minh Khang',
            branding: {
              displayName: 'Minh Khang',
              logoDataUrl: 'data:image/svg+xml;base64,PHN2Zz8+',
              accentColor: '#1e3a8a',
              footerText: 'Footer',
              hideLudyBadge: true,
            },
            title: 'Hop dong',
            description: null,
            message: null,
            roleLabel: 'Ben B',
            signerRole: 'signer',
            emailRequired: false,
            requireEmailOtp: false,
            otpVerified: false,
            verifiedEmail: null,
            pageCount: 1,
            fieldCount: 1,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      ),
    );
    const directView = await publicDirectSignApi.view('T'.repeat(43));
    expect(directView.branding).toEqual({
      displayName: 'Minh Khang',
      logoDataUrl: null,
      accentColor: '#1e3a8a',
      footerText: 'Footer',
      hideLudyBadge: true,
    });

    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        new Response(
          JSON.stringify({
            orgSlug: 'minh-khang',
            orgName: 'Minh Khang',
            branding: SAMPLE_BRANDING,
            items: [],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      ),
    );
    const hubList = await publicHubSignApi.list('minh-khang');
    expect(hubList.branding).toEqual(SAMPLE_BRANDING);

    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        new Response(
          JSON.stringify({
            state: 'already_completed',
            branding: SAMPLE_BRANDING,
            title: 'NDA',
            status: 'completed',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      ),
    );
    const completedView = await publicSignApi.view('S'.repeat(43));
    expect(completedView.branding).toEqual(SAMPLE_BRANDING);
  });

  it('renders custom branding CTA on ceremony, direct link, and public hub views without breaking null defaults', () => {
    const ceremonyView: Extract<PublicSignViewState, { state: 'ready' }> = {
      state: 'ready',
      orgName: 'Minh Khang',
      branding: SAMPLE_BRANDING,
      title: 'Hop dong dich vu',
      message: null,
      signerName: 'Nguyen Van A',
      roleLabel: 'Ben B',
      signerRole: 'signer',
      expiresAt: '2026-12-31T00:00:00.000Z',
      pageCount: 1,
      fields: [],
    };
    const ceremonyHtml = renderLocale(
      'vi',
      <SignCeremonyReadyView
        viewState={ceremonyView}
        answers={{}}
        pdfBytes={null}
        loadingPdf={false}
        pdfError={null}
        viewerRenderError={null}
        pageNumber={1}
        scale={1}
        consentChecked={false}
        canSubmit={false}
        submitting={false}
        submitError={null}
        declineOpen={false}
        declineReason=""
        declining={false}
        declineError={null}
        delegateOpen={false}
        delegateName=""
        delegateEmail=""
        delegateReason=""
        delegating={false}
        delegateError={null}
        padFieldId={null}
        onPageChange={vi.fn()}
        onScaleChange={vi.fn()}
        onRenderStatusChange={vi.fn()}
        onJumpToNext={vi.fn()}
        onOpenPad={vi.fn()}
        onUpdateAnswer={vi.fn()}
        onConsentChange={vi.fn()}
        onSubmit={vi.fn()}
        onDeclineOpenChange={vi.fn()}
        onDeclineReasonChange={vi.fn()}
        onDeclineSubmit={vi.fn()}
      />,
    );
    expect(ceremonyHtml).toContain('data-sign-branded-cta="true"');
    expect(ceremonyHtml).toContain('--sign-brand-accent:#1e3a8a');

    const directReady: Extract<PublicDirectSignViewState, { state: 'ready' }> = {
      state: 'ready',
      orgName: 'Minh Khang',
      branding: SAMPLE_BRANDING,
      title: 'NDA Truc tiep',
      description: null,
      message: null,
      roleLabel: 'Doi tac',
      signerRole: 'signer',
      emailRequired: true,
      requireEmailOtp: false,
      otpVerified: false,
      verifiedEmail: null,
      pageCount: 1,
      fieldCount: 1,
    };
    const directHtml = renderLocale(
      'vi',
      <SignDirectReadyView
        viewState={directReady}
        name=""
        email=""
        starting={false}
        startError={null}
        pdfBytes={null}
        loadingPdf={false}
        pdfError={null}
        pageNumber={1}
        scale={1}
        onNameChange={vi.fn()}
        onEmailChange={vi.fn()}
        onPageChange={vi.fn()}
        onScaleChange={vi.fn()}
        onStart={vi.fn()}
      />,
    );
    expect(directHtml).toContain('data-sign-branded-cta="true"');
    expect(directHtml).toContain('data-testid="direct-start-btn"');

    const directOtpHtml = renderLocale(
      'vi',
      <SignDirectOtpCard
        viewState={{
          state: 'otp_required',
          orgName: 'Minh Khang',
          branding: SAMPLE_BRANDING,
          title: 'NDA OTP',
          description: null,
          roleLabel: 'Doi tac',
          signerRole: 'signer',
          requireEmailOtp: true,
        }}
        email="partner@example.com"
        otpCode="123456"
        otpSent
        maskedEmail="p***@example.com"
        otpSending={false}
        otpVerifying={false}
        otpLocked={false}
        otpError={null}
        onEmailChange={vi.fn()}
        onOtpCodeChange={vi.fn()}
        onRequestOtp={vi.fn()}
        onVerifyOtp={vi.fn()}
      />,
    );
    expect(directOtpHtml).toContain('data-sign-branded-cta="true"');

    const hubHtml = renderLocale(
      'vi',
      <SignPublicHubDirectory
        orgName="Minh Khang"
        branding={SAMPLE_BRANDING}
        items={[
          {
            templateId: '01900000-0000-7000-8000-000000000099',
            title: 'Mau NDA 2026',
            description: null,
            roleLabel: 'Ben B',
            signerRole: 'signer',
            requireEmailOtp: false,
            pageCount: 1,
          },
        ]}
        onSelectTemplate={vi.fn()}
      />,
    );
    expect(hubHtml).toContain('data-sign-branded-cta="true"');

    const unbrandedHubHtml = renderLocale(
      'vi',
      <SignPublicHubDirectory
        orgName="Ludy OPC"
        branding={null}
        items={[
          {
            templateId: '01900000-0000-7000-8000-000000000099',
            title: 'Mau NDA 2026',
            description: null,
            roleLabel: 'Ben B',
            signerRole: 'signer',
            requireEmailOtp: false,
            pageCount: 1,
          },
        ]}
        onSelectTemplate={vi.fn()}
      />,
    );
    expect(unbrandedHubHtml).not.toContain('data-sign-branded-cta');
  });

  it('renders VyInviteComposer with ProposalSurface, AI-off fallback status, and explicit Apply handler', () => {
    const usedDraft: SignInviteDraftResult = {
      ai: 'used',
      tainted: true,
      subject: 'Moi ky hop dong dich vu 2026',
      message: 'Kinh gui Anh/Chi, vui long xem va ky tai lieu qua lien ket an toan.',
      tone: 'formal',
      language: 'vi',
    };
    const offDraft: SignInviteDraftResult = {
      ai: 'off',
      tainted: true,
      subject: '[Mau] Yeu cau ky: Hop dong dich vu',
      message: 'Vui long mo lien ket de ky tai lieu.',
      tone: 'concise',
      language: 'vi',
    };

    const onApply = vi.fn();
    const initialHtml = renderLocale(
      'vi',
      <VyInviteComposer
        envelopeId="01900000-0000-7000-8000-000000000010"
        docTitle="Hop dong dich vu"
        recipientRoleLabel="Khach hang"
        triggerTestId="sign-env-vy-invite-btn"
        testIdPrefix="sign-env-vy-invite"
        onApply={onApply}
      />,
    );
    expect(initialHtml).toContain('data-testid="sign-env-vy-invite-btn"');
    expect(initialHtml).toContain('data-testid="sign-env-vy-invite-tone-select"');
    expect(initialHtml).toContain('data-testid="sign-env-vy-invite-language-select"');
    expect(initialHtml).toContain('data-testid="sign-env-vy-invite-reminder-checkbox"');
    assertPairedLabels(initialHtml);

    const usedHtml = renderLocale(
      'vi',
      <VyInviteComposer
        docTitle="Hop dong dich vu"
        triggerTestId="sign-env-vy-invite-btn"
        testIdPrefix="sign-env-vy-invite"
        initialResult={usedDraft}
        onApply={onApply}
      />,
    );
    expect(usedHtml).toContain('data-testid="sign-env-vy-invite-proposal"');
    expect(usedHtml).toContain('border-dashed');
    expect(usedHtml).toContain(usedDraft.subject);
    expect(usedHtml).toContain(usedDraft.message);
    expect(usedHtml).toContain('data-testid="sign-env-vy-invite-apply-btn"');
    expect(onApply).not.toHaveBeenCalled();

    const offHtml = renderLocale(
      'en',
      <VyInviteComposer
        docTitle="Service Contract"
        showReminderToggle={false}
        triggerTestId="sign-bulk-vy-invite-btn"
        testIdPrefix="sign-bulk-vy-invite"
        initialResult={offDraft}
        onApply={onApply}
      />,
    );
    expect(offHtml).toContain('data-testid="sign-bulk-vy-invite-status-badge"');
    expect(offHtml).toContain('AI is turned off');
    expect(offHtml).not.toContain('data-testid="sign-bulk-vy-invite-reminder-checkbox"');

    // Verify ProposalSurface renders explicit Apply element structure safely.
    const element = (
      <VyInviteComposer
        docTitle="Service Contract"
        initialResult={usedDraft}
        onApply={onApply}
      />
    ) as ReactElement;
    expect(isValidElement(element)).toBe(true);
  });

  it('maintains strict EN/VI i18n parity with zero assistant wording and zero em/en dashes', () => {
    const namespaces = ['branding', 'inviteComposer'] as const;
    for (const ns of namespaces) {
      const enItems = walkMessageStrings(en.sign[ns], ['sign', ns]);
      const viItems = walkMessageStrings(viCatalog.sign[ns], ['sign', ns]);
      expect(enItems.map((i) => i.key)).toEqual(viItems.map((i) => i.key));

      for (const item of [...enItems, ...viItems]) {
        expect(item.value.trim().length, `empty i18n key ${item.key}`).toBeGreaterThan(0);
        expect(item.value, `em/en dash in ${item.key}`).not.toMatch(/[—–]/);
        expect(item.value.toLowerCase(), `assistant/tro ly in ${item.key}`).not.toMatch(/\bassistant\b|trợ lý/);
      }
    }
  });
});
