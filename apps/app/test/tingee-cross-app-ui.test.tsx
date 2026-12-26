// SPDX-License-Identifier: AGPL-3.0-only
// UI rendering, https:-only safety, i18n EN/VI parity, and Vy-only compliance tests for Tingee cross-app
// integration (#9534, #6822): public QuoteDocumentPage, SignCeremonyDepositCard, and PublicInstallmentScheduleCard.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  sanitizePublicPaymentCollection,
  type PublicPaymentCollectionView,
  type PublicQuoteVietQr,
  type QuoteDocument,
  type SignPublicDepositSummary,
  type SignPublicInstallmentItem,
} from '@ludy/kernel-contract';
import { I18nProvider } from '../src/i18n/provider.tsx';
import { activeLocale, catalog, setActiveLocale } from '../src/i18n/runtime.ts';

const testState = vi.hoisted(() => ({
  qc: null as unknown as QueryClient,
}));

vi.mock('@tanstack/react-router', () => ({
  Link: ({ children, to, ...rest }: { children?: unknown; to?: string; [k: string]: unknown }) => (
    <a href={typeof to === 'string' ? to : '#'} {...rest}>
      {children as never}
    </a>
  ),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  testState.qc = new QC({ defaultOptions: { queries: { retry: false } } });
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
    queryClient: testState.qc,
    client: {},
    errorMessage: (e: unknown) => String(e),
  };
});

vi.mock('../src/lib/screen-title.ts', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useScreenTitle: () => undefined,
}));

const { QuoteDocumentPage } = await import('../src/routes/quote-document.tsx');
const { SignCeremonyDepositCard } = await import('../src/components/sign/sign-ceremony-deposit-card.tsx');
const { PublicInstallmentScheduleCard } = await import('../src/components/sign/installment-schedule-card.tsx');

const TOKEN = 'q'.repeat(43);

function baseQuoteDoc(over: Partial<QuoteDocument> = {}): QuoteDocument {
  return {
    number: 'BG-2026-0099',
    revision: 1,
    status: 'sent',
    expired: false,
    validUntil: '2026-12-31',
    sentAt: '2026-12-17T03:00:00.000Z',
    notes: null,
    terms: null,
    subtotal: '1000000',
    vatAmount: '100000',
    total: '1100000',
    seller: {
      name: 'Cong ty TNHH Hoa Mai',
      taxCode: '0312345678',
      address: '12 Le Loi, Q1',
      phone: null,
      email: null,
      bankNote: 'VCB 0071001234567',
    },
    hasLogo: false,
    buyer: { name: 'Cong ty ABC', taxCode: null, address: null },
    lines: [
      {
        lineNo: 1,
        kind: 'item',
        description: 'Dich vu ke toan',
        unit: 'goi',
        quantity: '1',
        unitPrice: '1000000',
        discountPercent: '0',
        vatRate: '10%',
        amount: '1000000',
        vatAmount: '100000',
      },
    ],
    ...over,
  };
}

function renderQuote(locale: 'vi' | 'en', data: QuoteDocument): string {
  const qc = testState.qc;
  qc.clear();
  qc.setQueryData(['quote-document', TOKEN], data);
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
        <QuoteDocumentPage />
      </IntlProvider>
    </QueryClientProvider>,
  );
}

function renderSign(node: React.ReactElement, locale: 'vi' | 'en' = 'vi'): string {
  const prevLocale = activeLocale();
  setActiveLocale(locale);
  try {
    return renderToStaticMarkup(
      <QueryClientProvider client={testState.qc}>
        <I18nProvider>{node}</I18nProvider>
      </QueryClientProvider>,
    );
  } finally {
    setActiveLocale(prevLocale);
  }
}

describe('Tingee cross-app public quote and eSign deposit UI (#9534, #6822)', () => {
  const savedWindow = (globalThis as { window?: unknown }).window;

  beforeAll(() => {
    (globalThis as { window?: unknown }).window = {
      location: { hash: `#${TOKEN}` },
      localStorage: { getItem: () => null, setItem: () => undefined },
    };
  });

  afterAll(() => {
    (globalThis as { window?: unknown }).window = savedWindow;
  });

  beforeEach(() => {
    testState.qc.clear();
  });

  it('sanitizes public paymentCollection payloads by stripping unknown fields and rejecting non-https URLs', () => {
    const clean = sanitizePublicPaymentCollection({
      provider: 'tingee',
      status: 'pending',
      amount: '1100000',
      currency: 'VND',
      paymentUrl: 'https://pay.tingee.vn/checkout/abc',
      qrData: 'VIETQR-DATA',
      virtualAccountNumber: '8888111122',
      bankCode: 'MB',
      expiresAt: null,
      paidAt: null,
      orgId: 'leaked-org-id',
      intentId: 'leaked-intent-id',
      secretToken: 'leaked-secret',
    });
    expect(clean).toEqual({
      provider: 'tingee',
      status: 'pending',
      amount: '1100000',
      currency: 'VND',
      paymentUrl: 'https://pay.tingee.vn/checkout/abc',
      qrData: 'VIETQR-DATA',
      virtualAccountNumber: '8888111122',
      bankCode: 'MB',
      expiresAt: null,
      paidAt: null,
    });

    const unsafeUrl = sanitizePublicPaymentCollection({
      provider: 'sandbox',
      status: 'pending',
      amount: '500000',
      currency: 'VND',
      paymentUrl: 'javascript:alert(1)',
      qrData: null,
      virtualAccountNumber: '8888111122',
      bankCode: 'MB',
      expiresAt: null,
      paidAt: null,
    });
    expect(unsafeUrl?.paymentUrl).toBeNull();
    expect(unsafeUrl?.virtualAccountNumber).toBe('8888111122');
  });

  it('renders Tingee/sandbox payment collection on public QuoteDocumentPage in VI and EN, and falls back cleanly when disabled', () => {
    const pc: PublicPaymentCollectionView = {
      provider: 'tingee',
      status: 'pending',
      amount: '1100000',
      currency: 'VND',
      paymentUrl: 'https://pay.tingee.vn/q/0099',
      qrData: '00020101021238540010A00000072701240006970422011088880000990208QRIBFTTA5303704540711000005802VN6304ABCD',
      virtualAccountNumber: '8888000099',
      bankCode: 'MB',
      expiresAt: null,
      paidAt: null,
    };

    const htmlVi = renderQuote('vi', baseQuoteDoc({ paymentCollection: pc }));
    expect(htmlVi).toContain('data-testid="quote-payment-collection"');
    expect(htmlVi).toContain('Thanh toán trực tuyến &amp; VietQR');
    expect(htmlVi).toContain('href="https://pay.tingee.vn/q/0099"');
    expect(htmlVi).toContain('8888000099');
    expect(htmlVi).toContain('data-testid="quote-payment-collection-qr"');
    expect(htmlVi).not.toContain('Hỏi Dy');
    expect(htmlVi).not.toContain('Hỏi Ly');

    const htmlEn = renderQuote('en', baseQuoteDoc({ paymentCollection: { ...pc, status: 'paid', paidAt: '2026-12-17T08:00:00.000Z' } }));
    expect(htmlEn).toContain('Payment received');
    expect(htmlEn).not.toContain('data-testid="quote-payment-collection-link"');

    // Graceful fallback when paymentCollection is absent.
    const fallbackHtml = renderQuote('vi', baseQuoteDoc({ paymentCollection: null }));
    expect(fallbackHtml).not.toContain('data-testid="quote-payment-collection"');
    expect(fallbackHtml).toContain('VCB 0071001234567');
  });

  it('renders local VND VietQR with unique transfer code on public QuoteDocumentPage, hides it on non-VND quotes, and switches to paid badge once confirmed (#6822)', () => {
    const vietQr: PublicQuoteVietQr = {
      status: 'pending',
      transferCode: 'LDYQABCD2345',
      amount: '1100000',
      currency: 'VND',
      bankCode: 'VCB',
      accountNumber: '0071001234567',
      qrData: '00020101021238570010A00000072701270006970436011300710012345670208QRIBFTTA5303704540711000005802VN62160812LDYQABCD23456304ABCD',
      paidAt: null,
    };

    const htmlVi = renderQuote('vi', baseQuoteDoc({ currency: 'VND', vietQr }));
    expect(htmlVi).toContain('data-testid="quote-vietqr"');
    expect(htmlVi).toContain('Thanh toán chuyển khoản VietQR');
    expect(htmlVi).toContain('data-testid="quote-vietqr-svg"');
    expect(htmlVi).toContain('LDYQABCD2345');
    expect(htmlVi).toContain('0071001234567');
    expect(htmlVi).not.toContain('Hỏi Dy');
    expect(htmlVi).not.toContain('Hỏi Ly');

    const htmlEn = renderQuote('en', baseQuoteDoc({ currency: 'VND', vietQr }));
    expect(htmlEn).toContain('VietQR bank transfer');
    expect(htmlEn).toContain('LDYQABCD2345');

    // Non-VND (USD) quotes MUST NEVER render VND VietQR even if a vietQr object were present.
    const usdHtml = renderQuote('en', baseQuoteDoc({ currency: 'USD', vietQr }));
    expect(usdHtml).not.toContain('data-testid="quote-vietqr"');
    expect(usdHtml).not.toContain('data-testid="quote-vietqr-svg"');

    // Paid VND quote shows paid badge + date and hides pending QR SVG.
    const paidHtml = renderQuote(
      'vi',
      baseQuoteDoc({
        currency: 'VND',
        paymentStatus: 'paid',
        paymentPaidAt: '2026-12-18T08:00:00.000Z',
        vietQr: {
          ...vietQr,
          status: 'paid',
          bankCode: null,
          accountNumber: null,
          qrData: null,
          paidAt: '2026-12-18T08:00:00.000Z',
        },
      }),
    );
    expect(paidHtml).toContain('data-testid="quote-vietqr"');
    expect(paidHtml).toContain('Đã thanh toán');
    expect(paidHtml).toContain('data-testid="quote-vietqr-paid-at"');
    expect(paidHtml).not.toContain('data-testid="quote-vietqr-svg"');
  });

  it('renders Tingee payment link, VA, and automatic paid state on SignCeremonyDepositCard and PublicInstallmentScheduleCard', () => {
    const depositBase: SignPublicDepositSummary = {
      amount: '5000000',
      currency: 'VND',
      memoToken: 'CK-ABCD1234',
      dueDays: 3,
      note: null,
      bankCode: 'MB',
      bankName: 'MBBank',
      accountNumber: '0123456789',
      accountHolder: 'CONG TY HOA MAI',
      hasQrPng: false,
      emvcoPayload: null,
      signerNoticeAt: null,
      signerNoticeNote: null,
      signerProofFilename: null,
      signerProofSha256: null,
    };

    const pendingDepositHtml = renderSign(
      <SignCeremonyDepositCard
        token={'t'.repeat(43)}
        deposit={{
          ...depositBase,
          paymentCollection: {
            provider: 'tingee',
            status: 'pending',
            amount: '5000000',
            currency: 'VND',
            paymentUrl: 'https://pay.tingee.vn/dep/abcd',
            qrData: 'VIETQR-DEP-ABCD',
            virtualAccountNumber: '9999888877',
            bankCode: 'MB',
            expiresAt: null,
            paidAt: null,
          },
        }}
      />,
      'vi',
    );
    expect(pendingDepositHtml).toContain('data-testid="sign-ceremony-deposit-pay-online"');
    expect(pendingDepositHtml).toContain('href="https://pay.tingee.vn/dep/abcd"');
    expect(pendingDepositHtml).toContain('9999888877');
    expect(pendingDepositHtml).not.toContain('Hỏi Dy');
    expect(pendingDepositHtml).not.toContain('Hỏi Ly');

    const paidDepositHtml = renderSign(
      <SignCeremonyDepositCard
        token={'t'.repeat(43)}
        deposit={{
          ...depositBase,
          paymentCollection: {
            provider: 'tingee',
            status: 'paid',
            amount: '5000000',
            currency: 'VND',
            paymentUrl: null,
            qrData: null,
            virtualAccountNumber: '9999888877',
            bankCode: 'MB',
            expiresAt: null,
            paidAt: '2026-12-17T08:30:00.000Z',
          },
        }}
      />,
      'en',
    );
    expect(paidDepositHtml).toContain('data-testid="sign-ceremony-deposit-collection-paid"');
    expect(paidDepositHtml).toContain('Payment received');

    const installments: SignPublicInstallmentItem[] = [
      {
        seq: 1,
        label: 'Dot 1 - Dat coc 50%',
        amount: '5000000',
        currency: 'VND',
        percent: '50',
        dueDate: '2026-12-20',
        dueTrigger: 'Khi ky hop dong',
        paymentCode: 'CK-INST0001',
        status: 'pending',
        paidAt: null,
        emvcoPayload: null,
        paymentCollection: {
          provider: 'sandbox',
          status: 'pending',
          amount: '5000000',
          currency: 'VND',
          paymentUrl: 'https://sandbox.tingee.invalid/pay/inst1',
          qrData: 'VIETQR-INST-1',
          virtualAccountNumber: '8888777766',
          bankCode: 'MB',
          expiresAt: null,
          paidAt: null,
        },
      },
    ];
    const instHtml = renderSign(<PublicInstallmentScheduleCard installments={installments} bank={null} />, 'vi');
    expect(instHtml).toContain('data-testid="sign-ceremony-installment-pay-online-1"');
    expect(instHtml).toContain('href="https://sandbox.tingee.invalid/pay/inst1"');
    expect(instHtml).toContain('8888777766');
  });
});
