// SPDX-License-Identifier: AGPL-3.0-only
// Unit and SSR tests for eSign Slice 60 (#8142):
// - Pure deterministic 3-line summary builder: buildPreSignSummary (Line 1 who/what, Line 2 sharedSummary / Decimal installments / pricing_table / depositPreview / fields scope, Line 3 action & deadline)
// - CeremonyPreSignSummaryCard SSR rendering (desktop + 375px mobile, verified badge, 44px touch targets, AI-off)
// - SignCeremonyReadyView integration (preserves ceremony-mobile-terms-btn, CeremonyMobileTermsSheet, CounterpartySummaryBanner)
// - Gate isolation (never rendered on passcode_required or otp_required)
// - VI/EN i18n parity for sign.ceremony.preSignSummary
import { readFileSync } from 'node:fs';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import type { SignPricingTableConfig } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viCatalog } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import type { PublicSignField } from '../src/lib/sign-api.ts';
import {
  buildPreSignSummary,
  formatPreSignVnd,
  type ReadyPublicSignView,
} from '../src/lib/sign-pre-sign-summary.ts';

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const { createElement } = await import('react');
  return {
    ...(await importOriginal<object>()),
    Link: ({ children, to, ...rest }: { children?: ReactNode; to: string } & Record<string, unknown>) =>
      createElement('a', { href: to, ...rest }, children),
    useParams: () => ({ slug: 'acme', id: '01900000-0000-7000-8000-000000008142' }),
    useNavigate: () => vi.fn(),
  };
});

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  return {
    orpc: {},
    queryClient: new QC(),
    client: {},
    errorMessage: (e: unknown) => String(e),
    isStepUpRequired: () => false,
    apiFetch: vi.fn(),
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
    Dialog: ({ open, children }: { open?: boolean; children?: ReactNode }) =>
      open ? createElement('div', { 'data-testid': 'mock-dialog-root' }, children) : null,
    DialogClose: wrap('button'),
    DialogContent: wrap('div'),
    DialogDescription: wrap('p'),
    DialogFooter: wrap('div'),
    DialogHeader: wrap('div'),
    DialogTitle: wrap('h2'),
  };
});

vi.mock('../src/components/sign/pdf-canvas-viewer.tsx', async () => {
  const { createElement } = await import('react');
  return {
    PdfCanvasViewer: ({
      pageNumber,
      renderOverlay,
    }: {
      pageNumber: number;
      renderOverlay?: (page: number) => ReactNode;
    }) =>
      createElement(
        'div',
        { 'data-testid': 'mock-pdf-viewer' },
        renderOverlay ? renderOverlay(pageNumber) : null,
      ),
  };
});

const { CeremonyPreSignSummaryCard } = await import(
  '../src/components/sign/ceremony-pre-sign-summary-card.tsx'
);
const {
  CeremonyMobileTermsSheet,
  SignCeremonyPasscodeCard,
  SignCeremonyReadyView,
} = await import('../src/routes/sign-ceremony.tsx');

function renderLocale(node: ReactNode, locale: 'vi' | 'en' = 'vi'): string {
  return renderToStaticMarkup(
    <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
      {node}
    </IntlProvider>,
  );
}

function makeField(
  overrides: Partial<PublicSignField> & { id: string; fieldType: PublicSignField['fieldType'] },
): PublicSignField {
  return {
    documentId: null,
    pageNumber: 1,
    xNorm: 0.1,
    yNorm: 0.2,
    wNorm: 0.25,
    hNorm: 0.06,
    label: overrides.id,
    required: true,
    ...overrides,
  };
}

function makeReadyView(overrides: Partial<ReadyPublicSignView> = {}): ReadyPublicSignView {
  return {
    state: 'ready',
    orgName: 'Công ty TNHH Sao Mai',
    title: 'Hợp đồng dịch vụ 2026',
    message: null,
    signerName: 'Nguyễn Văn B',
    roleLabel: 'Bên B',
    signerRole: 'signer',
    expiresAt: '2026-12-31T10:30:00Z',
    pageCount: 4,
    fields: [
      makeField({ id: 'f-sig', fieldType: 'signature', label: 'Chữ ký Bên B' }),
      makeField({ id: 'f-text', fieldType: 'text', label: 'Họ và tên' }),
    ],
    ...overrides,
  };
}

describe('eSign Slice 60: buildPreSignSummary pure helper (#8142)', () => {
  it('builds Line 1 from branding displayName, packet doc/page counts, and roleLabel without duplicating viewState.title', () => {
    const view = makeReadyView({
      title: 'Hop dong bao mat PIN',
      branding: {
        displayName: 'Sao Mai Studio',
        logoDataUrl: null,
        accentColor: null,
        footerText: null,
        hideLudyBadge: false,
      },
      documents: [
        { id: 'doc-1', docIndex: 1, title: 'Hợp đồng chính', pageCount: 3, pageDimensions: [], sourceSha256: 'a' },
        { id: 'doc-2', docIndex: 2, title: 'Phụ lục giá', pageCount: 2, pageDimensions: [], sourceSha256: 'b' },
      ],
    });

    const summaryVi = buildPreSignSummary({
      viewState: view,
      locale: 'vi',
      incompleteRequiredCount: 2,
    });
    expect(summaryVi.line1.senderName).toBe('Sao Mai Studio');
    expect(summaryVi.line1.documentCount).toBe(2);
    expect(summaryVi.line1.totalPageCount).toBe(5);
    expect(summaryVi.line1.roleText).toBe('Bên B');
    expect(summaryVi.line1.text).toBe('Do Sao Mai Studio gửi (2 tài liệu, 5 trang) tới bạn với vai trò Bên B.');
    expect(summaryVi.line1.text).not.toContain(view.title);

    const summaryEn = buildPreSignSummary({
      viewState: view,
      locale: 'en',
      incompleteRequiredCount: 2,
    });
    expect(summaryEn.line1.text).toBe('Sent by Sao Mai Studio (2 documents, 5 pages) for you as Bên B.');
    expect(summaryEn.line1.text).not.toContain(view.title);
  });

  it('prioritizes verified sharedSummary first sentence or top keyTerm for Line 2', () => {
    const withText = makeReadyView({
      sharedSummary: {
        summaryText: 'Hợp đồng cung cấp phần mềm trong 12 tháng. Thanh toán theo 2 đợt.',
        keyTerms: [{ label: 'Giá trị', value: '50.000.000 VND', pageNumber: 1, quoteExcerpt: null }],
      },
      installments: [
        {
          seq: 1,
          label: 'Đợt 1',
          amount: '25000000',
          currency: 'VND',
          percent: '50',
          dueDate: '2026-12-20',
          dueTrigger: null,
          paymentCode: 'PAY1',
          status: 'pending',
          paidAt: null,
        },
      ],
    });

    const summary1 = buildPreSignSummary({
      viewState: withText,
      locale: 'vi',
      incompleteRequiredCount: 1,
    });
    expect(summary1.line2.source).toBe('shared_summary');
    expect(summary1.line2.verifiedBySender).toBe(true);
    expect(summary1.line2.text).toBe('Hợp đồng cung cấp phần mềm trong 12 tháng.');

    const withKeyTermOnly = makeReadyView({
      sharedSummary: {
        summaryText: null,
        keyTerms: [{ label: 'Thời hạn', value: '12 tháng tự gia hạn', pageNumber: 2, quoteExcerpt: null }],
      },
    });
    const summary2 = buildPreSignSummary({
      viewState: withKeyTermOnly,
      locale: 'vi',
      incompleteRequiredCount: 1,
    });
    expect(summary2.line2.source).toBe('shared_summary');
    expect(summary2.line2.verifiedBySender).toBe(true);
    expect(summary2.line2.text).toBe('Thời hạn: 12 tháng tự gia hạn');
  });

  it('sums installments strictly with Decimal when sharedSummary is absent', () => {
    const view = makeReadyView({
      sharedSummary: null,
      installments: [
        {
          seq: 1,
          label: 'Đợt 1',
          amount: '12500000.40',
          currency: 'VND',
          percent: '50',
          dueDate: '2026-12-20',
          dueTrigger: null,
          paymentCode: 'PAY1',
          status: 'pending',
          paidAt: null,
        },
        {
          seq: 2,
          label: 'Đợt 2',
          amount: '12500000.60',
          currency: 'VND',
          percent: '50',
          dueDate: '2027-01-20',
          dueTrigger: null,
          paymentCode: 'PAY2',
          status: 'pending',
          paidAt: null,
        },
      ],
    });

    const summary = buildPreSignSummary({
      viewState: view,
      locale: 'vi',
      incompleteRequiredCount: 2,
    });
    expect(summary.line2.source).toBe('installments');
    expect(summary.line2.verifiedBySender).toBe(false);
    expect(summary.line2.totalAmountVnd).toBe('25000001');
    expect(summary.line2.text).toContain('25.000.001 VND');
    expect(summary.line2.text).toContain('2 đợt thanh toán');
    expect(formatPreSignVnd('25000001', 'en')).toBe('25,000,001 VND');
  });

  it('computes pricing_table total via Decimal from live selection or default config', () => {
    const pricingConfig: SignPricingTableConfig = {
      currency: 'VND',
      vatRate: '10',
      packages: [
        { id: 'pkg-basic', name: 'Gói Cơ bản', unitPrice: '10000000', defaultSelected: true },
      ],
      addons: [
        { id: 'addon-1', name: 'Hỗ trợ ưu tiên', unitPrice: '2000000', defaultQty: 1 },
      ],
    };
    const pricingField = makeField({
      id: 'f-pricing',
      fieldType: 'pricing_table',
      label: 'Bảng giá',
      options: pricingConfig,
    });
    const view = makeReadyView({
      fields: [pricingField, makeField({ id: 'f-sig', fieldType: 'signature' })],
    });

    const fallbackSummary = buildPreSignSummary({
      viewState: view,
      locale: 'vi',
      incompleteRequiredCount: 2,
    });
    expect(fallbackSummary.line2.source).toBe('pricing_table');
    expect(fallbackSummary.line2.totalAmountVnd).toBe('13200000');
    expect(fallbackSummary.line2.text).toContain('13.200.000 VND');

    const liveSummary = buildPreSignSummary({
      viewState: view,
      locale: 'en',
      incompleteRequiredCount: 1,
      computedPricingTotals: {
        'f-pricing': { grandTotal: '16500000', currency: 'VND' },
      },
    });
    expect(liveSummary.line2.source).toBe('pricing_table');
    expect(liveSummary.line2.totalAmountVnd).toBe('16500000');
    expect(liveSummary.line2.text).toContain('16,500,000 VND');
  });

  it('uses depositPreview percentage when no sharedSummary, installments, or pricing_table exist', () => {
    const view = makeReadyView({
      depositPreview: {
        amountMode: 'formula',
        formulaFieldKey: 'total_value',
        depositPercent: 30,
      },
    });

    const summary = buildPreSignSummary({
      viewState: view,
      locale: 'vi',
      incompleteRequiredCount: 1,
    });
    expect(summary.line2.source).toBe('deposit_preview');
    expect(summary.line2.depositPercent).toBe('30');
    expect(summary.line2.text).toContain('30%');
  });

  it('includes live ROUND_HALF_UP deposit and remaining balance in Line 2 when pricing_table matches depositPreview (#13135)', () => {
    const pricingConfig: SignPricingTableConfig = {
      currency: 'VND',
      vatRate: '10',
      packages: [{ id: 'pkg-pro', name: 'Pro', unitPrice: '10000000', defaultSelected: true }],
      addons: [{ id: 'seo', name: 'SEO', unitPrice: '2000000', defaultQty: 2 }],
    };
    const pricingField = makeField({
      id: 'f-pricing',
      fieldKey: 'pkg_quote',
      fieldType: 'pricing_table',
      label: 'Bảng giá',
      options: pricingConfig,
    });
    const matchedView = makeReadyView({
      fields: [pricingField, makeField({ id: 'f-sig', fieldType: 'signature' })],
      depositPreview: {
        amountMode: 'formula',
        formulaFieldKey: 'pkg_quote',
        depositPercent: 30,
      },
    });

    const viSummary = buildPreSignSummary({
      viewState: matchedView,
      locale: 'vi',
      incompleteRequiredCount: 1,
      computedPricingTotals: { 'f-pricing': { grandTotal: '15400000', currency: 'VND' } },
    });
    expect(viSummary.line2.source).toBe('pricing_table');
    expect(viSummary.line2.totalAmountVnd).toBe('15400000');
    expect(viSummary.line2.depositPercent).toBe('30');
    expect(viSummary.line2.text).toContain('15.400.000 VND');
    expect(viSummary.line2.text).toContain('4.620.000 VND');
    expect(viSummary.line2.text).toContain('10.780.000 VND');

    const unmatchedView = makeReadyView({
      fields: [pricingField, makeField({ id: 'f-sig', fieldType: 'signature' })],
      depositPreview: {
        amountMode: 'formula',
        formulaFieldKey: 'other_field',
        depositPercent: 30,
      },
    });
    const enUnmatched = buildPreSignSummary({
      viewState: unmatchedView,
      locale: 'en',
      incompleteRequiredCount: 1,
      computedPricingTotals: { 'f-pricing': { grandTotal: '15400000', currency: 'VND' } },
    });
    expect(enUnmatched.line2.depositPercent).toBeNull();
    expect(enUnmatched.line2.text).not.toContain('4,620,000 VND');

    // Duplicate fieldKey must suppress deposit breakdown (never sum 2x) to match dry-run & server guards.
    const dupPricingField = makeField({
      id: 'f-pricing-dup',
      fieldKey: 'pkg_quote',
      fieldType: 'pricing_table',
      label: 'Bảng giá 2',
      options: pricingConfig,
    });
    const duplicateSummary = buildPreSignSummary({
      viewState: makeReadyView({
        fields: [pricingField, dupPricingField, makeField({ id: 'f-sig', fieldType: 'signature' })],
        depositPreview: {
          amountMode: 'formula',
          formulaFieldKey: 'pkg_quote',
          depositPercent: 30,
        },
      }),
      locale: 'en',
      incompleteRequiredCount: 1,
      computedPricingTotals: {
        'f-pricing': { grandTotal: '15400000', currency: 'VND' },
        'f-pricing-dup': { grandTotal: '15400000', currency: 'VND' },
      },
    });
    expect(duplicateSummary.line2.depositPercent).toBeNull();
    expect(duplicateSummary.line2.text).not.toContain('9,240,000 VND');

    // Missing computedPricingTotals must NOT derive a deposit from fallback totals (single without default or multi with discount).
    const singleNoDefaultField = makeField({
      id: 'f-pricing-nodef',
      fieldKey: 'pkg_quote',
      fieldType: 'pricing_table',
      label: 'Bảng giá',
      options: {
        currency: 'VND',
        vatRate: '10',
        packages: [{ id: 'pkg-a', name: 'A', unitPrice: '10000000' }],
        addons: [],
      },
    });
    const noDefaultSummary = buildPreSignSummary({
      viewState: makeReadyView({
        fields: [singleNoDefaultField, makeField({ id: 'f-sig', fieldType: 'signature' })],
        depositPreview: {
          amountMode: 'formula',
          formulaFieldKey: 'pkg_quote',
          depositPercent: 30,
        },
      }),
      locale: 'en',
      incompleteRequiredCount: 1,
    });
    expect(noDefaultSummary.line2.depositPercent).toBeNull();
    expect(noDefaultSummary.line2.text).not.toContain('VietQR deposit');

    const multiDiscountField = makeField({
      id: 'f-pricing-multi',
      fieldKey: 'pkg_quote',
      fieldType: 'pricing_table',
      label: 'Bảng giá',
      options: {
        currency: 'VND',
        selectionMode: 'multi',
        vatRate: '10',
        discountPercent: '20',
        packages: [
          { id: 'pkg-base', name: 'Base', unitPrice: '10000000', optional: true },
        ],
        addons: [],
      },
    });
    const multiDiscountSummary = buildPreSignSummary({
      viewState: makeReadyView({
        fields: [multiDiscountField, makeField({ id: 'f-sig', fieldType: 'signature' })],
        depositPreview: {
          amountMode: 'formula',
          formulaFieldKey: 'pkg_quote',
          depositPercent: 30,
        },
      }),
      locale: 'vi',
      incompleteRequiredCount: 1,
    });
    expect(multiDiscountSummary.line2.depositPercent).toBeNull();
    expect(multiDiscountSummary.line2.text).not.toContain('Cọc VietQR');
  });

  it('falls back to required fields scope + OTP/delegation notes and handles signer vs approver Line 3', () => {
    const signerView = makeReadyView({
      requireEmailOtp: true,
      otpVerified: true,
      allowDelegation: true,
      fields: [
        makeField({ id: 'f-sig', fieldType: 'signature' }),
        makeField({ id: 'f-init', fieldType: 'initials' }),
        makeField({ id: 'f-stamp', fieldType: 'stamp' }),
        makeField({ id: 'f-att', fieldType: 'attachment' }),
        makeField({ id: 'f-txt', fieldType: 'text' }),
      ],
    });

    const pendingSigner = buildPreSignSummary({
      viewState: signerView,
      locale: 'vi',
      incompleteRequiredCount: 3,
    });
    expect(pendingSigner.line2.source).toBe('fields_scope');
    expect(pendingSigner.line2.requiredFieldCounts).toEqual({
      signature: 1,
      initials: 1,
      stamp: 1,
      attachment: 1,
      other: 1,
    });
    expect(pendingSigner.line2.text).toContain('1 chữ ký');
    expect(pendingSigner.line2.text).toContain('đã xác thực OTP email');
    expect(pendingSigner.line2.text).toContain('cho phép ủy quyền ký');
    expect(pendingSigner.line3.actionKind).toBe('jump_next_required');
    expect(pendingSigner.line3.remainingRequiredCount).toBe(3);
    expect(pendingSigner.line3.deadlineText).toBeTruthy();
    expect(pendingSigner.line3.text).toContain('Còn 3 ô bắt buộc');

    const readySigner = buildPreSignSummary({
      viewState: signerView,
      locale: 'en',
      incompleteRequiredCount: 0,
    });
    expect(readySigner.line3.actionKind).toBe('ready_to_finish');
    expect(readySigner.line3.text).toContain('All required fields are complete');

    const approverView = makeReadyView({
      signerRole: 'approver',
      roleLabel: 'Giám đốc duyệt',
      fields: [],
    });
    const approverSummary = buildPreSignSummary({
      viewState: approverView,
      locale: 'vi',
      incompleteRequiredCount: 0,
      isApproverCeremony: true,
    });
    expect(approverSummary.line2.source).toBe('fields_scope');
    expect(approverSummary.line2.text).toContain('không cần vẽ chữ ký');
    expect(approverSummary.line3.actionKind).toBe('approver_review');
    expect(approverSummary.line3.text).toContain('phê duyệt');
  });
});

describe('eSign Slice 60: CeremonyPreSignSummaryCard & SignCeremonyReadyView SSR (#8142)', () => {
  const baseView = makeReadyView({
    sharedSummary: {
      summaryText: 'Hợp đồng thiết kế website trọn gói. Bàn giao sau 30 ngày.',
      keyTerms: [{ label: 'Bảo hành', value: '12 tháng', pageNumber: 2, quoteExcerpt: null }],
    },
  });

  const baseReadyProps = {
    viewState: baseView,
    answers: {},
    pdfBytes: new Uint8Array([37, 80, 68, 70]),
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
    onPageChange: () => {},
    onScaleChange: () => {},
    onRenderStatusChange: () => {},
    onJumpToNext: () => {},
    onOpenPad: () => {},
    onUpdateAnswer: () => {},
    onConsentChange: () => {},
    onSubmit: () => {},
    onDeclineOpenChange: () => {},
    onDeclineReasonChange: () => {},
    onDeclineSubmit: () => {},
  };

  it('renders CeremonyPreSignSummaryCard with 3 lines, verified badge, and 44px action buttons', () => {
    const html = renderLocale(
      <CeremonyPreSignSummaryCard
        viewState={baseView}
        visibleFields={baseView.fields}
        incompleteRequiredCount={2}
        isApproverCeremony={false}
        onJumpNextRequired={() => {}}
        onOpenFullTerms={() => {}}
      />,
      'vi',
    );

    expect(html).toContain('data-testid="ceremony-pre-sign-summary-card"');
    expect(html).toContain('data-testid="ceremony-pre-sign-summary-verified-badge"');
    expect(html).toContain('data-testid="ceremony-pre-sign-summary-toggle"');
    expect(html).toContain('data-testid="ceremony-pre-sign-summary-line-1"');
    expect(html).toContain('data-testid="ceremony-pre-sign-summary-line-2"');
    expect(html).toContain('data-testid="ceremony-pre-sign-summary-line-3"');
    expect(html).toContain('data-testid="ceremony-pre-sign-summary-jump-btn"');
    expect(html).toContain('data-testid="ceremony-pre-sign-summary-terms-btn"');
    expect(html).toContain('min-h-11');
    expect(html).not.toContain(baseView.title);
  });

  it('mounts CeremonyPreSignSummaryCard in SignCeremonyReadyView and preserves existing terms/summary testids', () => {
    const html = renderLocale(<SignCeremonyReadyView {...baseReadyProps} />, 'vi');
    expect(html).toContain('data-testid="ceremony-pre-sign-summary-card"');
    expect(html).toContain('data-testid="ceremony-mobile-terms-btn"');
    expect(html).toContain('data-testid="counterparty-shared-summary-card"');

    const sheetHtml = renderLocale(
      <CeremonyMobileTermsSheet
        open={true}
        onOpenChange={() => {}}
        viewState={baseView}
        documentCount={1}
        totalPageCount={4}
        isApproverCeremony={false}
        onJumpToPage={() => {}}
      />,
      'vi',
    );
    expect(sheetHtml).toContain('data-testid="ceremony-mobile-terms-sheet"');
  });

  it('never renders CeremonyPreSignSummaryCard on passcode gate and suppresses jump button for approver', () => {
    const passcodeHtml = renderLocale(
      <SignCeremonyPasscodeCard
        passcodeHint="4 số cuối mã đơn"
        passcodeInput=""
        onPasscodeInputChange={() => {}}
        passcodeError={null}
        passcodeLocked={false}
        passcodeVerifying={false}
        onSubmit={() => {}}
      />,
      'vi',
    );
    expect(passcodeHtml).not.toContain('ceremony-pre-sign-summary-card');

    const approverHtml = renderLocale(
      <SignCeremonyReadyView
        {...baseReadyProps}
        viewState={makeReadyView({ signerRole: 'approver', roleLabel: 'Người duyệt', fields: [] })}
      />,
      'vi',
    );
    expect(approverHtml).toContain('data-testid="ceremony-pre-sign-summary-card"');
    expect(approverHtml).not.toContain('data-testid="ceremony-pre-sign-summary-jump-btn"');
    expect(approverHtml).not.toContain('data-testid="ceremony-pre-sign-summary-verified-badge"');
  });

  it('guarantees zero AI calls, zero em dashes, and VI/EN i18n key parity', () => {
    const helperSrc = readFileSync(new URL('../src/lib/sign-pre-sign-summary.ts', import.meta.url), 'utf8');
    const cardSrc = readFileSync(
      new URL('../src/components/sign/ceremony-pre-sign-summary-card.tsx', import.meta.url),
      'utf8',
    );
    const routeSrc = readFileSync(new URL('../src/routes/sign-ceremony.tsx', import.meta.url), 'utf8');

    for (const src of [helperSrc, cardSrc]) {
      expect(src).not.toContain('orpc.ai');
      expect(src).not.toContain('—');
    }

    // Verify CeremonyPreSignSummaryCard is mounted only once (inside SignCeremonyReadyView, never on otp/passcode gates).
    const mountMatches = routeSrc.match(/<CeremonyPreSignSummaryCard\b/g) ?? [];
    expect(mountMatches).toHaveLength(1);

    const viKeys = Object.keys(viCatalog.sign.ceremony.preSignSummary).sort();
    const enKeys = Object.keys(en.sign.ceremony.preSignSummary).sort();
    expect(viKeys).toEqual(enKeys);
    for (const key of viKeys) {
      const viVal = viCatalog.sign.ceremony.preSignSummary[key as keyof typeof viCatalog.sign.ceremony.preSignSummary];
      const enVal = en.sign.ceremony.preSignSummary[key as keyof typeof en.sign.ceremony.preSignSummary];
      expect(viVal).not.toContain('—');
      expect(enVal).not.toContain('—');
    }
  });
});
