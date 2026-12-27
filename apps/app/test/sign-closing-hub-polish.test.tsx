// SPDX-License-Identifier: AGPL-3.0-only
// Unit and SSR tests for Wave 55C folded 1-link closing hub polish (#13136):
// read-only Intro Deck packet tab badge, Seller Contact strip with strict URL/field allowlisting,
// and non-token public quote-to-sign bridge on accepted quotes (ZERO bearer signer tokens on /-/quote).
import type { ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { QuoteDocument } from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';

const apiState = vi.hoisted(() => ({ current: null as unknown as QueryClient }));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  const qc = new QC();
  apiState.current = qc;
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
    queryClient: qc,
    client: {},
    errorMessage: (e: unknown) => String(e),
    isStepUpRequired: () => false,
    apiFetch: vi.fn(),
    fetchFile: vi.fn(),
    uploadFiles: vi.fn(),
  };
});

vi.mock('../src/lib/screen-title.ts', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useScreenTitle: () => undefined,
}));

import type { PublicSignViewState } from '../src/lib/sign-api.ts';

const { publicSignApi } = await import('../src/lib/sign-api.ts');
const {
  SellerContactStrip,
  safeMailtoHref,
  safeTelHref,
  safeZaloHref,
  sanitizePublicSellerContact,
} = await import('../src/components/sign/seller-contact-strip.tsx');
const { SignPacketTabs, isIntroDeckPacketDoc } = await import('../src/components/sign/sign-packet-tabs.tsx');
const { SignCeremonyReadyView } = await import('../src/routes/sign-ceremony.tsx');
const {
  QuoteDocumentPage,
  extractQuoteLinkedSignBridgeUrl,
  resolveSafeQuoteSignBridgeUrl,
} = await import('../src/routes/quote-document.tsx');

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  apiState.current?.clear();
});

function renderVi(node: ReactNode, qc = new QueryClient()): string {
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
        {node}
      </IntlProvider>
    </QueryClientProvider>,
  );
}

function renderEn(node: ReactNode, qc = new QueryClient()): string {
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <IntlProvider locale="en" messages={catalog('en')} timeZone="Asia/Ho_Chi_Minh">
        {node}
      </IntlProvider>
    </QueryClientProvider>,
  );
}

const DOC_1_ID = '01900000-0000-7000-8000-000000000901';
const DOC_2_ID = '01900000-0000-7000-8000-000000000902';
const SIGN_TOKEN = 's'.repeat(43);
const QUOTE_TOKEN = 'q'.repeat(43);

function baseReadyView(
  overrides: Partial<Extract<PublicSignViewState, { state: 'ready' }>> = {},
): Extract<PublicSignViewState, { state: 'ready' }> {
  return {
    state: 'ready',
    orgName: 'Cong ty TNHH Hoa Mai',
    title: 'Hop dong dich vu 2026',
    message: null,
    signerName: 'Tran Thi B',
    roleLabel: 'Ben B',
    signerRole: 'signer',
    expiresAt: '2026-12-30T00:00:00Z',
    pageCount: 5,
    sharedSummary: null,
    documents: [
      {
        id: DOC_1_ID,
        docIndex: 1,
        title: 'Hợp đồng dịch vụ',
        pageCount: 3,
        pageDimensions: [{ pageNumber: 1, widthPt: 595, heightPt: 842 }],
        sourceSha256: 'a'.repeat(64),
        packetRole: 'contract',
        isReadOnly: false,
      },
      {
        id: DOC_2_ID,
        docIndex: 2,
        title: 'Hồ sơ năng lực & Giới thiệu',
        pageCount: 2,
        pageDimensions: [{ pageNumber: 1, widthPt: 595, heightPt: 842 }],
        sourceSha256: 'b'.repeat(64),
        packetRole: 'intro_deck',
        isReadOnly: true,
      },
    ],
    fields: [
      {
        id: 'field-sig-1',
        documentId: DOC_1_ID,
        fieldType: 'signature',
        pageNumber: 1,
        xNorm: 0.1,
        yNorm: 0.7,
        wNorm: 0.2,
        hNorm: 0.08,
        label: 'Chữ ký bên B',
        required: true,
      },
    ],
    ...overrides,
  };
}

function baseCeremonyProps(viewState: Extract<PublicSignViewState, { state: 'ready' }>, activeDocumentKey = DOC_1_ID) {
  return {
    viewState,
    answers: {},
    activeDocumentKey,
    pdfBytes: null,
    loadingPdf: false,
    pdfError: null,
    viewerRenderError: null,
    pageNumber: 1,
    scale: 1,
    consentChecked: false,
    canSubmit: false,
    submitting: false,
    submitError: null,
    declineOpen: false,
    declineReason: '',
    declining: false,
    declineError: null,
    padFieldId: null,
    onPageChange: vi.fn(),
    onScaleChange: vi.fn(),
    onRenderStatusChange: vi.fn(),
    onJumpToNext: vi.fn(),
    onOpenPad: vi.fn(),
    onUpdateAnswer: vi.fn(),
    onConsentChange: vi.fn(),
    onSubmit: vi.fn(),
    onDeclineOpenChange: vi.fn(),
    onDeclineReasonChange: vi.fn(),
    onDeclineSubmit: vi.fn(),
  };
}

function baseQuoteDoc(overrides: Partial<QuoteDocument> = {}): QuoteDocument {
  return {
    number: 'BG-2026-0196',
    revision: 1,
    status: 'accepted',
    expired: false,
    validUntil: '2026-12-31',
    sentAt: '2026-12-01T03:00:00.000Z',
    notes: null,
    terms: null,
    subtotal: '10000000',
    vatAmount: '1000000',
    total: '11000000',
    seller: {
      name: 'Công ty TNHH Hoa Mai',
      taxCode: '0312345678',
      address: '12 Lê Lợi, Quận 1',
      phone: '0912345678',
      email: 'sales@hoamai.test',
      bankNote: null,
    },
    hasLogo: false,
    buyer: {
      name: 'Công ty ABC',
      taxCode: '0109876543',
      address: '5 Trần Phú, Hà Nội',
    },
    lines: [
      {
        lineNo: 1,
        kind: 'item',
        description: 'Gói triển khai',
        unit: 'gói',
        quantity: '1',
        unitPrice: '10000000',
        discountPercent: '0',
        vatRate: '10%',
        amount: '10000000',
        vatAmount: '1000000',
      },
    ],
    acceptedByName: 'Nguyễn Văn A',
    acceptedAt: '2026-12-02T03:00:00.000Z',
    ...overrides,
  };
}

describe('Seller contact strip & URL sanitizers (#13136)', () => {
  it('validates tel:, mailto:, and Zalo links strictly and rejects unsafe inputs', () => {
    expect(safeTelHref('0912 345 678')).toBe('tel:0912345678');
    expect(safeTelHref('+84-912-345-678')).toBe('tel:+84912345678');
    expect(safeTelHref('028 3829 1234 ext 12')).toBeNull();
    expect(safeTelHref('javascript:alert(1)')).toBeNull();

    expect(safeMailtoHref('sales@hoamai.test')).toBe('mailto:sales@hoamai.test');
    expect(safeMailtoHref('bad?bcc=attacker@example.com')).toBeNull();
    expect(safeMailtoHref('bad..dot@hoamai.test')).toBeNull();
    expect(safeMailtoHref('bad@.hoamai.test')).toBeNull();
    expect(safeMailtoHref('sales@hoamai.test\r\nBcc: attacker@example.com')).toBeNull();

    expect(safeZaloHref('0912345678')).toBe('https://zalo.me/0912345678');
    expect(safeZaloHref('+84987654321')).toBe('https://zalo.me/0987654321');
    expect(safeZaloHref('https://zalo.me/hoamaishop')).toBe('https://zalo.me/hoamaishop');
    expect(safeZaloHref('http://zalo.me/hoamaishop')).toBeNull();
    expect(safeZaloHref('https://zalo.me.evil.example/hoamaishop')).toBeNull();
    expect(safeZaloHref('https://zalo.me@example.com/hoamaishop')).toBeNull();
    expect(safeZaloHref('https://zalo.me/hoamaishop?redirect=evil')).toBeNull();
    expect(safeZaloHref('https://zalo.me/../admin')).toBeNull();
    expect(safeZaloHref('https://zalo.me/%2e%2e/admin')).toBeNull();
    expect(safeTelHref('090\u00a0123\u00a04567')).toBeNull();
    expect(safeZaloHref('javascript:alert(1)')).toBeNull();
    expect(safeZaloHref('02838291234')).toBeNull();
  });

  it('drops internal org fields and returns null when no actionable contact exists', () => {
    const cleaned = sanitizePublicSellerContact(
      {
        name: 'Nguyen Minh',
        role: 'Quan ly kinh doanh',
        phone: '0912345678',
        email: 'minh@hoamai.test',
        internalNotes: 'SECRET_MARGIN_40',
        orgId: 'org-secret-id',
        accessToken: 'tok-secret',
      },
      'Fallback Org',
    );
    expect(cleaned).toEqual({
      name: 'Nguyen Minh',
      role: 'Quan ly kinh doanh',
      phone: '0912345678',
      zaloUrl: 'https://zalo.me/0912345678',
      email: 'minh@hoamai.test',
    });
    expect(sanitizePublicSellerContact({ name: 'Org Only' })).toBeNull();
    expect(sanitizePublicSellerContact(null, 'Org Only')).toBeNull();
    expect(sanitizePublicSellerContact({ phone: '0912\u0000345678' })).toBeNull();
    expect(sanitizePublicSellerContact({ phone: 'javascript:alert(1)', email: 'bad?bcc=attacker@example.com' })).toBeNull();
    expect(sanitizePublicSellerContact({ phone: '0912345678', zaloUrl: 'https://evil.example/x' })?.zaloUrl).toBeNull();
  });

  it('renders accessible VI/EN SellerContactStrip with min-h-11 links and zero internal secrets', () => {
    const contact = {
      name: 'Nguyễn Minh',
      role: 'Trưởng nhóm kinh doanh',
      phone: '0912345678',
      email: 'minh@hoamai.test',
      internalNotes: 'INTERNAL_SECRET_DO_NOT_LEAK',
    } as Record<string, unknown>;

    const viHtml = renderVi(<SellerContactStrip contact={contact} />);
    expect(viHtml).toContain('data-testid="seller-contact-strip"');
    expect(viHtml).toContain('Liên hệ người phụ trách');
    expect(viHtml).toContain('Nguyễn Minh');
    expect(viHtml).toContain('Trưởng nhóm kinh doanh');
    expect(viHtml).toContain('href="tel:0912345678"');
    expect(viHtml).toContain('href="https://zalo.me/0912345678"');
    expect(viHtml).toContain('rel="noopener noreferrer"');
    expect(viHtml).toContain('href="mailto:minh@hoamai.test"');
    expect(viHtml).toContain('min-h-11');
    expect(viHtml).toContain('[overflow-wrap:anywhere]');
    expect(viHtml).not.toContain('INTERNAL_SECRET_DO_NOT_LEAK');

    const enHtml = renderEn(<SellerContactStrip contact={contact} />);
    expect(enHtml).toContain('Seller contact');
    expect(enHtml).toContain('Message on Zalo');
    expect(enHtml).toContain('Send email');

    expect(renderVi(<SellerContactStrip contact={null} />)).toBe('');
  });

  it('preserves sanitized sellerContact and explicit intro-deck document flags through publicSignApi.view()', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            state: 'ready',
            orgName: 'Cong ty TNHH Hoa Mai',
            title: 'Hop dong dich vu 2026',
            message: null,
            signerName: 'Tran Thi B',
            roleLabel: 'Ben B',
            signerRole: 'signer',
            expiresAt: '2026-12-30T00:00:00Z',
            pageCount: 5,
            sellerContact: {
              name: 'Le Hoang',
              role: 'Phu trach hop dong',
              phone: '0987654321',
              email: 'hoang@hoamai.test',
              internalNotes: 'NEVER_LEAK_FROM_API',
            },
            documents: [
              {
                id: DOC_1_ID,
                docIndex: 1,
                title: 'Hợp đồng giới thiệu khách hàng',
                pageCount: 3,
                pageDimensions: [{ pageNumber: 1, widthPt: 595, heightPt: 842 }],
                sourceSha256: 'a'.repeat(64),
                packetRole: 'contract',
                isReadOnly: false,
              },
              {
                id: DOC_2_ID,
                docIndex: 2,
                title: 'Hồ sơ năng lực 2026',
                pageCount: 2,
                pageDimensions: [{ pageNumber: 1, widthPt: 595, heightPt: 842 }],
                sourceSha256: 'b'.repeat(64),
                packetRole: 'intro_deck',
                isReadOnly: true,
              },
            ],
            fields: [],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      ),
    );

    const view = await publicSignApi.view(SIGN_TOKEN);
    expect(view.state).toBe('ready');
    if (view.state !== 'ready') return;
    expect(view.sellerContact).toEqual({
      name: 'Le Hoang',
      role: 'Phu trach hop dong',
      phone: '0987654321',
      zaloUrl: 'https://zalo.me/0987654321',
      email: 'hoang@hoamai.test',
    });
    expect(view.documents?.[0]?.packetRole).toBe('contract');
    expect(view.documents?.[0]?.isReadOnly).toBeUndefined();
    expect(view.documents?.[1]?.packetRole).toBe('intro_deck');
    expect(view.documents?.[1]?.isReadOnly).toBe(true);
  });
});

describe('Intro Deck packet tab badge (#13136)', () => {
  it('requires explicit server flags and never mislabels contracts containing intro-like words', () => {
    expect(isIntroDeckPacketDoc({ packetRole: 'intro_deck' })).toBe(true);
    expect(isIntroDeckPacketDoc({ isReadOnly: true })).toBe(true);
    expect(isIntroDeckPacketDoc({ packetRole: 'contract', isReadOnly: false })).toBe(false);
    expect(isIntroDeckPacketDoc({ packetRole: 'appendix', isReadOnly: false })).toBe(false);
    expect(isIntroDeckPacketDoc({})).toBe(false);

    const referralContractHtml = renderVi(
      <SignPacketTabs
        items={[
          {
            key: DOC_1_ID,
            documentId: DOC_1_ID,
            docIndex: 1,
            title: 'Hợp đồng giới thiệu khách hàng',
            pageCount: 3,
            remainingRequiredCount: 0,
            totalRequiredCount: 0,
          },
          {
            key: DOC_2_ID,
            documentId: DOC_2_ID,
            docIndex: 2,
            title: 'Phụ lục hợp đồng catalogue',
            pageCount: 2,
            remainingRequiredCount: 0,
            totalRequiredCount: 0,
          },
        ]}
        activeKey={DOC_1_ID}
        onSelect={vi.fn()}
      />,
    );
    expect(referralContractHtml).not.toContain('sign-packet-tab-intro-badge-');
    expect(referralContractHtml).not.toContain('data-intro-deck="true"');
  });

  it('renders read-only Giới thiệu / Intro badge and hides signing-progress badges on intro tabs', () => {
    const viHtml = renderVi(
      <SignPacketTabs
        items={[
          {
            key: DOC_1_ID,
            documentId: DOC_1_ID,
            docIndex: 1,
            title: 'Hợp đồng chính',
            pageCount: 3,
            remainingRequiredCount: 1,
            totalRequiredCount: 1,
            packetRole: 'contract',
          },
          {
            key: DOC_2_ID,
            documentId: DOC_2_ID,
            docIndex: 2,
            title: 'Hồ sơ năng lực',
            pageCount: 2,
            remainingRequiredCount: 0,
            totalRequiredCount: 0,
            packetRole: 'intro_deck',
            isReadOnly: true,
          },
        ]}
        activeKey={DOC_2_ID}
        onSelect={vi.fn()}
      />,
    );
    expect(viHtml).toContain('role="tablist"');
    expect(viHtml).toContain('data-testid="sign-packet-tab-intro-badge-2"');
    expect(viHtml).toContain('Giới thiệu');
    expect(viHtml).toContain('data-intro-deck="true"');
    expect(viHtml).toContain('tài liệu giới thiệu chỉ xem, không cần ký');
    expect(viHtml).toContain('1 bắt buộc');
    expect(viHtml).not.toContain('sign-packet-tab-intro-badge-1');

    const enHtml = renderEn(
      <SignPacketTabs
        items={[
          { key: DOC_1_ID, documentId: DOC_1_ID, docIndex: 1, title: 'Main Contract', pageCount: 3 },
          {
            key: DOC_2_ID,
            documentId: DOC_2_ID,
            docIndex: 2,
            title: 'Company Profile',
            pageCount: 2,
            packetRole: 'intro_deck',
            isReadOnly: true,
          },
        ]}
        activeKey={DOC_2_ID}
        onSelect={vi.fn()}
      />,
    );
    expect(enHtml).toContain('Intro');
    expect(enHtml).toContain('read-only intro deck, no signature required');
  });

  it('integrates SellerContactStrip and Intro Deck tab badge in SignCeremonyReadyView (AI off)', () => {
    const viewWithContact = baseReadyView({
      sharedSummary: null,
      sellerContact: {
        name: 'Lê Hoàng',
        role: 'Phụ trách hợp đồng',
        phone: '0987654321',
        email: 'hoang@hoamai.test',
      },
    });

    const html = renderVi(<SignCeremonyReadyView {...baseCeremonyProps(viewWithContact, DOC_2_ID)} />);
    expect(html).toContain('data-testid="seller-contact-strip"');
    expect(html).toContain('Lê Hoàng');
    expect(html).toContain('data-testid="sign-packet-tab-intro-badge-2"');
    expect(html).toContain('data-testid="sign-packet-intro-deck-notice"');

    const inPersonHtml = renderVi(
      <SignCeremonyReadyView {...baseCeremonyProps({ ...viewWithContact, inPerson: true }, DOC_1_ID)} />,
    );
    expect(inPersonHtml).not.toContain('data-testid="seller-contact-strip"');

    // Regression: a document flagged as intro_deck that still carries a required field must NOT hide missing badges or claim read-only.
    const flaggedWithField = baseReadyView({
      fields: [
        {
          id: 'field-sig-doc2',
          documentId: DOC_2_ID,
          fieldType: 'signature',
          pageNumber: 1,
          xNorm: 0.1,
          yNorm: 0.7,
          wNorm: 0.2,
          hNorm: 0.08,
          label: 'Chữ ký bắt buộc',
          required: true,
        },
      ],
    });
    const flaggedHtml = renderVi(<SignCeremonyReadyView {...baseCeremonyProps(flaggedWithField, DOC_2_ID)} />);
    expect(flaggedHtml).not.toContain('data-testid="sign-packet-tab-intro-badge-2"');
    expect(flaggedHtml).not.toContain('data-testid="sign-packet-intro-deck-notice"');
    expect(flaggedHtml).toContain('1 bắt buộc');
  });
});

describe('Quote-to-sign non-token bridge (#13136)', () => {
  it('allows only non-token public hub paths (/-/sign/p/<orgSlug>) and rejects bearer tokens', () => {
    expect(resolveSafeQuoteSignBridgeUrl('/-/sign/p/hoa-mai')).toBe('/-/sign/p/hoa-mai');
    expect(resolveSafeQuoteSignBridgeUrl('/-/sign/p/acme2026')).toBe('/-/sign/p/acme2026');

    expect(resolveSafeQuoteSignBridgeUrl(`/-/sign#${SIGN_TOKEN}`)).toBeNull();
    expect(resolveSafeQuoteSignBridgeUrl(`/#/sign#${SIGN_TOKEN}`)).toBeNull();
    expect(resolveSafeQuoteSignBridgeUrl('/-/sign')).toBeNull();
    expect(resolveSafeQuoteSignBridgeUrl('/-/sign/p/hoa-mai?token=abc')).toBeNull();
    expect(resolveSafeQuoteSignBridgeUrl('/-/sign/p/hoa-mai#secret')).toBeNull();
    expect(resolveSafeQuoteSignBridgeUrl('https://evil.example/-/sign/p/hoa-mai')).toBeNull();
    expect(resolveSafeQuoteSignBridgeUrl('//evil.example/-/sign/p/hoa-mai')).toBeNull();
    expect(resolveSafeQuoteSignBridgeUrl('javascript:alert(1)')).toBeNull();

    expect(extractQuoteLinkedSignBridgeUrl({ signBridge: { directSignPath: '/-/sign/p/hoa-mai' } })).toBe(
      '/-/sign/p/hoa-mai',
    );
    expect(extractQuoteLinkedSignBridgeUrl({ signBridge: { directSignPath: `/-/sign#${SIGN_TOKEN}` } })).toBeNull();
    expect(extractQuoteLinkedSignBridgeUrl({ signBridge: { directSignPath: null } })).toBeNull();
  });

  it('renders 1-tap public-hub button or safe personal-link status banner strictly on accepted quotes', () => {
    vi.stubGlobal('window', {
      location: { hash: `#${QUOTE_TOKEN}`, origin: 'https://app.ludy.vn' },
      localStorage: { getItem: () => null, setItem: () => undefined },
    });

    const acceptedPublicHub = baseQuoteDoc({
      signBridge: {
        envelopeTitle: 'Hợp đồng dịch vụ 2026',
        status: 'sent',
        directSignPath: '/-/sign/p/hoa-mai',
      },
    });
    apiState.current.setQueryData(['quote-document', QUOTE_TOKEN], acceptedPublicHub);
    const viHubHtml = renderVi(<QuoteDocumentPage />, apiState.current);
    expect(viHubHtml).toContain('data-testid="quote-to-sign-bridge"');
    expect(viHubHtml).toContain('href="/-/sign/p/hoa-mai"');
    expect(viHubHtml).toContain('referrerPolicy="no-referrer"');
    expect(viHubHtml).toContain('min-h-11');
    expect(viHubHtml).toContain('Mở trang ký hợp đồng');

    const enHubHtml = renderEn(<QuoteDocumentPage />, apiState.current);
    expect(enHubHtml).toContain('Open signing ceremony');

    const acceptedPersonalOnly = baseQuoteDoc({
      signBridge: {
        envelopeTitle: 'Hợp đồng dịch vụ 2026',
        status: 'sent',
        directSignPath: null,
      },
    });
    apiState.current.setQueryData(['quote-document', QUOTE_TOKEN], acceptedPersonalOnly);
    const viPersonalHtml = renderVi(<QuoteDocumentPage />, apiState.current);
    expect(viPersonalHtml).toContain('data-testid="quote-to-sign-bridge"');
    expect(viPersonalHtml).not.toContain('data-testid="quote-to-sign-bridge-btn"');
    expect(viPersonalHtml).toContain('liên kết ký riêng');
    expect(viPersonalHtml).not.toContain(SIGN_TOKEN);

    const acceptedCompleted = baseQuoteDoc({
      signBridge: {
        envelopeTitle: 'Hợp đồng dịch vụ 2026',
        status: 'completed',
        directSignPath: null,
      },
    });
    apiState.current.setQueryData(['quote-document', QUOTE_TOKEN], acceptedCompleted);
    expect(renderVi(<QuoteDocumentPage />, apiState.current)).toContain('đã được ký hoàn tất');

    const sentWithBridge = baseQuoteDoc({
      status: 'sent',
      signBridge: {
        envelopeTitle: 'Hợp đồng dịch vụ 2026',
        status: 'sent',
        directSignPath: '/-/sign/p/hoa-mai',
      },
    });
    apiState.current.setQueryData(['quote-document', QUOTE_TOKEN], sentWithBridge);
    expect(renderVi(<QuoteDocumentPage />, apiState.current)).not.toContain('data-testid="quote-to-sign-bridge"');
  });
});
