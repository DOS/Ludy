// SPDX-License-Identifier: AGPL-3.0-only
// Unit, bilingual SSR, and mounted DOM tests for Wave 53A Auto-Derived 375px Mobile Form-First Ceremony Mode (#12993).
import { act, useState, type ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { enterpriseCheckDigit } from '@ludy/l10n-vn';
import { IntlProvider } from 'use-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  countMobileFormDataFields,
  detectVietnamFieldFormat,
  evaluateVietnamFormatHint,
  groupMobileFormFields,
  shouldDefaultToMobileFormMode,
} from '../src/features/sign/ceremony-mobile-form.ts';
import { catalog } from '../src/i18n/runtime.ts';
import type { PublicSignField, PublicSignViewState } from '../src/lib/sign-api.ts';
import type { CeremonyFieldAnswer } from '../src/lib/sign-ceremony-validation.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

vi.mock('../src/lib/api-base.ts', () => ({
  serverOrigin: () => 'http://localhost:8080',
  apiUrl: (path: string) => path,
  apiFetch: vi.fn(),
  apiErrorFromResponse: vi.fn(),
  retryWhileBusy: vi.fn(),
  getCurrentOrg: () => 'org-alpha',
}));

vi.mock('../src/components/sign/pdf-canvas-viewer.tsx', () => ({
  PdfCanvasViewer: ({
    pageNumber,
    renderOverlay,
  }: {
    pageNumber: number;
    renderOverlay?: (page: number) => ReactElement;
  }) => <div data-testid="mock-pdf-viewer">{renderOverlay ? renderOverlay(pageNumber) : null}</div>,
}));

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { SignCeremonyReadyView } = await import('../src/routes/sign-ceremony.tsx');

function renderLocale(element: ReactElement, locale: 'vi' | 'en' = 'vi'): string {
  return renderToStaticMarkup(
    <IntlProvider locale={locale} messages={catalog(locale)}>
      {element}
    </IntlProvider>,
  );
}

function byTestId(container: FakeDomNode, testId: string): FakeDomNode | null {
  return container.querySelector(`[data-testid="${testId}"]`);
}

const SYNTHETIC_MST_PREFIX = '990000001';
const SYNTHETIC_VALID_MST = `${SYNTHETIC_MST_PREFIX}${enterpriseCheckDigit(SYNTHETIC_MST_PREFIX)}`;
const SYNTHETIC_VALID_BRANCH_MST = `${SYNTHETIC_VALID_MST}-001`;

const PRICING_CONFIG = {
  currency: 'VND',
  vatRate: '10',
  packages: [
    { id: 'starter', name: 'Gói Cơ Bản', unitPrice: '5000000', defaultSelected: true },
    { id: 'pro', name: 'Gói Chuyên Nghiệp', unitPrice: '10000000' },
  ],
  addons: [],
};

const MULTI_FIELD_CEREMONY_FIELDS: PublicSignField[] = [
  {
    id: 'f-mst',
    fieldKey: 'company_mst',
    fieldType: 'text',
    pageNumber: 1,
    xNorm: 0.1,
    yNorm: 0.15,
    wNorm: 0.3,
    hNorm: 0.05,
    label: 'Mã số thuế (MST)',
    required: true,
    validation: { preset: 'vn_mst' },
  },
  {
    id: 'f-cccd',
    fieldKey: 'signer_cccd',
    fieldType: 'text',
    pageNumber: 1,
    xNorm: 0.1,
    yNorm: 0.24,
    wNorm: 0.3,
    hNorm: 0.05,
    label: 'Số CCCD người đại diện',
    required: true,
  },
  {
    id: 'f-phone',
    fieldKey: 'contact_phone',
    fieldType: 'text',
    pageNumber: 1,
    xNorm: 0.1,
    yNorm: 0.33,
    wNorm: 0.3,
    hNorm: 0.05,
    label: 'Số điện thoại liên hệ',
    required: false,
  },
  {
    id: 'f-qty',
    fieldKey: 'seat_count',
    fieldType: 'number',
    pageNumber: 1,
    xNorm: 0.1,
    yNorm: 0.42,
    wNorm: 0.2,
    hNorm: 0.05,
    label: 'Số lượng tài khoản',
    required: true,
  },
  {
    id: 'f-total-formula',
    fieldKey: 'total_fee',
    fieldType: 'formula',
    pageNumber: 1,
    xNorm: 0.4,
    yNorm: 0.42,
    wNorm: 0.25,
    hNorm: 0.05,
    label: 'Tổng phí tạm tính',
    required: false,
    formula: {
      expression: 'seat_count * 1000000',
      decimals: 0,
      currency: 'VND',
    },
  },
  {
    id: 'f-extra-toggle',
    fieldKey: 'need_vat_invoice',
    fieldType: 'checkbox',
    pageNumber: 1,
    xNorm: 0.1,
    yNorm: 0.52,
    wNorm: 0.05,
    hNorm: 0.04,
    label: 'Yêu cầu xuất hóa đơn VAT',
    required: false,
  },
  {
    id: 'f-conditional-email',
    fieldKey: 'vat_email',
    fieldType: 'text',
    pageNumber: 1,
    xNorm: 0.1,
    yNorm: 0.6,
    wNorm: 0.35,
    hNorm: 0.05,
    label: 'Email nhận hóa đơn VAT',
    required: true,
    condition: {
      mode: 'all',
      rules: [{ fieldKey: 'need_vat_invoice', op: 'is_checked' }],
    },
  },
  {
    id: 'f-pricing',
    fieldKey: 'service_package',
    fieldType: 'pricing_table',
    pageNumber: 1,
    xNorm: 0.1,
    yNorm: 0.7,
    wNorm: 0.8,
    hNorm: 0.15,
    label: 'Chọn gói dịch vụ',
    required: true,
    options: [JSON.stringify(PRICING_CONFIG)],
  },
  {
    id: 'f-init-1',
    fieldType: 'initials',
    pageNumber: 1,
    xNorm: 0.8,
    yNorm: 0.9,
    wNorm: 0.14,
    hNorm: 0.06,
    label: 'Ký nháy trang 1',
    required: true,
  },
  {
    id: 'f-sig-2',
    fieldType: 'signature',
    pageNumber: 2,
    xNorm: 0.2,
    yNorm: 0.72,
    wNorm: 0.25,
    hNorm: 0.08,
    label: 'Chữ ký bên B',
    required: true,
  },
  {
    id: 'f-stamp-2',
    fieldType: 'stamp',
    pageNumber: 2,
    xNorm: 0.55,
    yNorm: 0.72,
    wNorm: 0.18,
    hNorm: 0.1,
    label: 'Con dấu công ty',
    required: false,
  },
];

const READY_VIEW_MULTI: Extract<PublicSignViewState, { state: 'ready' }> = {
  state: 'ready',
  orgName: 'Công ty TNHH Minh Anh',
  title: 'Hợp đồng cung cấp dịch vụ 2026',
  message: null,
  signerName: 'Nguyễn Văn A',
  roleLabel: 'Bên B',
  signerRole: 'signer',
  expiresAt: '2026-12-31T00:00:00.000Z',
  pageCount: 2,
  fields: MULTI_FIELD_CEREMONY_FIELDS,
  sharedSummary: null,
};

const READY_VIEW_SIGNATURE_ONLY: Extract<PublicSignViewState, { state: 'ready' }> = {
  ...READY_VIEW_MULTI,
  fields: [
    {
      id: 'f-only-sig',
      fieldType: 'signature',
      pageNumber: 1,
      xNorm: 0.2,
      yNorm: 0.7,
      wNorm: 0.25,
      hNorm: 0.08,
      label: 'Chữ ký bên B',
      required: true,
    },
  ],
};

const BASE_NOOP_HANDLERS = {
  pdfBytes: null,
  loadingPdf: false,
  pdfError: null,
  viewerRenderError: null,
  pageNumber: 1,
  scale: 1,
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

describe('Wave 53A: ceremony-mobile-form deterministic helpers (#12993)', () => {
  it('enables mobile form-first mode only when viewport < 768px, non-approver, and >= 2 data fields', () => {
    expect(countMobileFormDataFields(MULTI_FIELD_CEREMONY_FIELDS)).toBe(7);
    expect(
      shouldDefaultToMobileFormMode({
        viewportWidth: 375,
        fields: MULTI_FIELD_CEREMONY_FIELDS,
        isApproverCeremony: false,
      }),
    ).toBe(true);

    expect(
      shouldDefaultToMobileFormMode({
        viewportWidth: 768,
        fields: MULTI_FIELD_CEREMONY_FIELDS,
        isApproverCeremony: false,
      }),
    ).toBe(false);

    expect(
      shouldDefaultToMobileFormMode({
        viewportWidth: 1440,
        fields: MULTI_FIELD_CEREMONY_FIELDS,
        isApproverCeremony: false,
      }),
    ).toBe(false);

    expect(
      shouldDefaultToMobileFormMode({
        viewportWidth: 375,
        fields: READY_VIEW_SIGNATURE_ONLY.fields,
        isApproverCeremony: false,
      }),
    ).toBe(false);

    expect(
      shouldDefaultToMobileFormMode({
        viewportWidth: 375,
        fields: MULTI_FIELD_CEREMONY_FIELDS,
        isApproverCeremony: true,
      }),
    ).toBe(false);
  });

  it('groups fields naturally into info -> pricing -> sign with progress counts', () => {
    const grouped = groupMobileFormFields({
      visibleFields: MULTI_FIELD_CEREMONY_FIELDS.filter((f) => f.id !== 'f-conditional-email'),
      answers: {
        'f-mst': { valueText: SYNTHETIC_VALID_MST },
        'f-qty': { valueText: '3' },
      },
    });

    expect(grouped.info.fields.map((f) => f.id)).toEqual([
      'f-mst',
      'f-cccd',
      'f-phone',
      'f-qty',
      'f-total-formula',
      'f-extra-toggle',
    ]);
    expect(grouped.pricing.fields.map((f) => f.id)).toEqual(['f-pricing']);
    expect(grouped.sign.fields.map((f) => f.id)).toEqual(['f-init-1', 'f-sig-2', 'f-stamp-2']);
    expect(grouped.hasPricingGroup).toBe(true);
    expect(grouped.info.totalRequired).toBe(3);
    expect(grouped.info.completedRequired).toBe(2);
    expect(grouped.firstUnfilledSignField?.id).toBe('f-init-1');
  });

  it('detects and validates Vietnam MST (10/13), CCCD (9/12), and phone format hints inline while excluding metadata labels and respecting presets', () => {
    expect(detectVietnamFieldFormat(MULTI_FIELD_CEREMONY_FIELDS[0]!)).toBe('mst');
    expect(detectVietnamFieldFormat(MULTI_FIELD_CEREMONY_FIELDS[1]!)).toBe('cccd');
    expect(detectVietnamFieldFormat(MULTI_FIELD_CEREMONY_FIELDS[2]!)).toBe('phone');

    // Negative cases: metadata labels and explicit non-VN presets must not be misclassified
    expect(
      detectVietnamFieldFormat({
        fieldType: 'text',
        fieldKey: 'cccd_issue_place',
        label: 'Nơi cấp CCCD',
      }),
    ).toBeNull();
    expect(
      detectVietnamFieldFormat({
        fieldType: 'text',
        fieldKey: 'cccd_issue_date',
        label: 'Ngày cấp CCCD',
      }),
    ).toBeNull();
    expect(
      detectVietnamFieldFormat({
        fieldType: 'text',
        fieldKey: 'contact_email',
        label: 'Email / Zalo',
        validation: { preset: 'email' },
      }),
    ).toBeNull();

    // Label-inferred (lenient) hints
    expect(evaluateVietnamFormatHint('mst', '').hintCode).toBe('mst_hint');
    expect(evaluateVietnamFormatHint('mst', SYNTHETIC_VALID_MST).status).toBe('valid');
    expect(evaluateVietnamFormatHint('mst', SYNTHETIC_VALID_BRANCH_MST).status).toBe('valid');
    expect(evaluateVietnamFormatHint('mst', '12345').status).toBe('invalid');

    expect(evaluateVietnamFormatHint('cccd', '').hintCode).toBe('cccd_hint');
    expect(evaluateVietnamFormatHint('cccd', '079095001234').status).toBe('valid');
    expect(evaluateVietnamFormatHint('cccd', '025123456').status).toBe('valid');
    expect(evaluateVietnamFormatHint('cccd', '07909500').status).toBe('invalid');

    expect(evaluateVietnamFormatHint('phone', '').hintCode).toBe('phone_hint');
    expect(evaluateVietnamFormatHint('phone', '0912345678').status).toBe('valid');
    expect(evaluateVietnamFormatHint('phone', '+84 912 345 678').status).toBe('valid');
    expect(evaluateVietnamFormatHint('phone', '02838123456').status).toBe('valid');
    expect(evaluateVietnamFormatHint('phone', '0111222').status).toBe('invalid');

    // Preset-strict parity: vn_cccd requires 12 digits starting with 0; vn_mst requires hyphen for 13-digit branch
    expect(evaluateVietnamFormatHint('cccd', '025123456', { preset: 'vn_cccd' }).status).toBe('invalid');
    expect(evaluateVietnamFormatHint('cccd', '079095001234', { preset: 'vn_cccd' }).status).toBe('valid');
    expect(evaluateVietnamFormatHint('mst', `${SYNTHETIC_VALID_MST}001`, { preset: 'vn_mst' }).status).toBe('invalid');
    expect(evaluateVietnamFormatHint('mst', SYNTHETIC_VALID_BRANCH_MST, { preset: 'vn_mst' }).status).toBe('valid');
  });
});

describe('Wave 53A: SignCeremonyReadyView bilingual SSR & mounted DOM interactions (#12993)', () => {
  let harness: ReturnType<typeof createScopedDomHarness> | null = null;
  let root: ReturnType<typeof createRoot> | null = null;
  const origScrollIntoView = (FakeDomNode.prototype as unknown as { scrollIntoView?: unknown }).scrollIntoView;

  afterEach(async () => {
    (FakeDomNode.prototype as unknown as { scrollIntoView?: unknown }).scrollIntoView = origScrollIntoView;
    root = null;
    if (harness) {
      await harness.teardownScopedDom();
      harness = null;
    }
  });

  it('defaults to Mobile Form-First mode on 375px with >=2 data fields (VI & EN) and keeps 1440px / signature-only canvas-first', () => {
    const mobileViHtml = renderLocale(
      <SignCeremonyReadyView
        {...BASE_NOOP_HANDLERS}
        viewportWidth={375}
        viewState={READY_VIEW_MULTI}
        answers={{ 'f-qty': { valueText: '3' } }}
        consentChecked={false}
        canSubmit={false}
      />,
      'vi',
    );

    expect(mobileViHtml).toContain('data-testid="ceremony-mobile-mode-toggle"');
    expect(mobileViHtml).toContain('Điền dạng biểu mẫu');
    expect(mobileViHtml).toContain('Xem trên trang PDF');
    expect(mobileViHtml).toContain('data-testid="ceremony-mobile-form-sheet"');
    expect(mobileViHtml).toContain('Điền nhanh trên điện thoại');
    expect(mobileViHtml).toContain('data-testid="mobile-form-group-info"');
    expect(mobileViHtml).toContain('data-testid="mobile-form-group-pricing"');
    expect(mobileViHtml).toContain('data-testid="mobile-form-group-sign"');
    expect(mobileViHtml).toContain('min-h-11');
    expect(mobileViHtml).toContain('3,000,000 VND');
    expect(mobileViHtml).toContain('data-testid="mobile-form-vn-hint-f-mst"');
    expect(mobileViHtml).not.toContain('data-testid="mock-pdf-viewer"');
    expect(mobileViHtml).not.toContain('data-testid="mobile-form-field-card-f-conditional-email"');

    const mobileEnHtml = renderLocale(
      <SignCeremonyReadyView
        {...BASE_NOOP_HANDLERS}
        viewportWidth={375}
        viewState={READY_VIEW_MULTI}
        answers={{}}
        consentChecked={false}
        canSubmit={false}
      />,
      'en',
    );
    expect(mobileEnHtml).toContain('Fill as form');
    expect(mobileEnHtml).toContain('View on PDF');
    expect(mobileEnHtml).toContain('Quick mobile form');
    expect(mobileEnHtml).toContain('Preview PDF &amp; 1-Tap Sign');

    const desktopHtml = renderLocale(
      <SignCeremonyReadyView
        {...BASE_NOOP_HANDLERS}
        viewportWidth={1440}
        viewState={READY_VIEW_MULTI}
        answers={{}}
        consentChecked={false}
        canSubmit={false}
      />,
      'vi',
    );
    expect(desktopHtml).not.toContain('data-testid="ceremony-mobile-mode-toggle"');
    expect(desktopHtml).not.toContain('data-testid="ceremony-mobile-form-sheet"');
    expect(desktopHtml).toContain('data-testid="mock-pdf-viewer"');

    const sigOnlyMobileHtml = renderLocale(
      <SignCeremonyReadyView
        {...BASE_NOOP_HANDLERS}
        viewportWidth={375}
        viewState={READY_VIEW_SIGNATURE_ONLY}
        answers={{}}
        consentChecked={false}
        canSubmit={false}
      />,
      'vi',
    );
    expect(sigOnlyMobileHtml).not.toContain('data-testid="ceremony-mobile-mode-toggle"');
    expect(sigOnlyMobileHtml).not.toContain('data-testid="ceremony-mobile-form-sheet"');
    expect(sigOnlyMobileHtml).toContain('data-testid="mock-pdf-viewer"');
  });

  it('preserves field answers across form/PDF toggle, updates conditional fields live, and jumps to Step 2 PDF + 1-tap sign', async () => {
    harness = createScopedDomHarness();
    const body = harness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    root = createRoot(container as unknown as Element);
    harness.setMountedRoot(root);

    const onPageChange = vi.fn();
    const onOpenPad = vi.fn();
    const scrollSpy = vi.fn();
    (FakeDomNode.prototype as unknown as { scrollIntoView: typeof scrollSpy }).scrollIntoView = scrollSpy;

    let toggleVatInHarness: (() => void) | null = null;
    function StatefulCeremonyHarness() {
      const [answers, setAnswers] = useState<Record<string, CeremonyFieldAnswer>>({
        'f-mst': { valueText: SYNTHETIC_VALID_MST },
        'f-qty': { valueText: '2' },
      });
      toggleVatInHarness = () => {
        setAnswers((prev) => ({
          ...prev,
          'f-extra-toggle': { valueChecked: !prev['f-extra-toggle']?.valueChecked },
        }));
      };
      return (
        <SignCeremonyReadyView
          {...BASE_NOOP_HANDLERS}
          viewportWidth={375}
          viewState={READY_VIEW_MULTI}
          answers={answers}
          consentChecked={false}
          canSubmit={false}
          onPageChange={onPageChange}
          onOpenPad={onOpenPad}
          onUpdateAnswer={(fieldId, updater) => {
            setAnswers((prev) => ({
              ...prev,
              [fieldId]: updater(prev[fieldId]),
            }));
          }}
        />
      );
    }

    await act(async () => {
      root?.render(
        <IntlProvider locale="vi" messages={catalog('vi')}>
          <StatefulCeremonyHarness />
        </IntlProvider>,
      );
    });

    // Starts in Step 1 Mobile Form-First mode
    expect(byTestId(container, 'ceremony-mobile-form-sheet')).not.toBeNull();
    expect(byTestId(container, 'mock-pdf-viewer')).toBeNull();
    expect(byTestId(container, 'ceremony-mode-toggle-form')?.getAttribute('aria-pressed')).toBe('true');
    expect(byTestId(container, 'mobile-form-vn-hint-f-mst')?.getAttribute('data-hint-status')).toBe('valid');

    // Conditional field is hidden initially
    expect(byTestId(container, 'mobile-form-field-card-f-conditional-email')).toBeNull();

    // Toggle VAT checkbox -> conditional email field appears immediately via evaluateSignFieldLogic
    expect(container.querySelector('#ceremony-field-checkbox-f-extra-toggle')).not.toBeNull();
    await act(async () => {
      toggleVatInHarness?.();
    });
    expect(byTestId(container, 'mobile-form-field-card-f-conditional-email')).not.toBeNull();

    // Toggle to PDF view via segmented toggle -> answers preserved & PDF viewer shown
    await act(async () => {
      byTestId(container, 'ceremony-mode-toggle-pdf')?.dispatchEvent({
        type: 'click',
        button: 0,
        bubbles: true,
        cancelable: true,
      });
    });
    expect(byTestId(container, 'ceremony-mobile-form-sheet')).toBeNull();
    expect(byTestId(container, 'mock-pdf-viewer')).not.toBeNull();
    expect(byTestId(container, 'ceremony-mobile-step2-sign-bar')).not.toBeNull();
    expect(byTestId(container, 'ceremony-overlay-field-f-mst')?.textContent).toContain(SYNTHETIC_VALID_MST);

    // Toggle back to Form view -> answers and conditional visibility remain preserved
    await act(async () => {
      byTestId(container, 'ceremony-mode-toggle-form')?.dispatchEvent({
        type: 'click',
        button: 0,
        bubbles: true,
        cancelable: true,
      });
    });
    expect(byTestId(container, 'ceremony-mobile-form-sheet')).not.toBeNull();
    expect(byTestId(container, 'mobile-form-field-card-f-conditional-email')).not.toBeNull();

    // Click Step 2 CTA -> jumps to PDF preview + deferred scroll + 1-tap Signature / Initial-All / Stamp bar
    scrollSpy.mockClear();
    await act(async () => {
      byTestId(container, 'mobile-form-step2-cta')?.dispatchEvent({
        type: 'click',
        button: 0,
        bubbles: true,
        cancelable: true,
      });
    });
    expect(byTestId(container, 'mock-pdf-viewer')).not.toBeNull();
    expect(byTestId(container, 'ceremony-mobile-step2-sign-bar')).not.toBeNull();
    expect(scrollSpy).toHaveBeenCalled();

    // 1-tap Signature opens pad for f-sig-2
    await act(async () => {
      byTestId(container, 'ceremony-step2-sign-btn')?.dispatchEvent({
        type: 'click',
        button: 0,
        bubbles: true,
        cancelable: true,
      });
    });
    expect(onOpenPad).toHaveBeenCalledWith('f-sig-2');

    // 1-tap Initial-All opens pad for f-init-1
    await act(async () => {
      byTestId(container, 'ceremony-step2-initial-all-btn')?.dispatchEvent({
        type: 'click',
        button: 0,
        bubbles: true,
        cancelable: true,
      });
    });
    expect(onOpenPad).toHaveBeenCalledWith('f-init-1');

    // 1-tap Stamp opens pad for optional f-stamp-2
    await act(async () => {
      byTestId(container, 'ceremony-step2-stamp-btn')?.dispatchEvent({
        type: 'click',
        button: 0,
        bubbles: true,
        cancelable: true,
      });
    });
    expect(onOpenPad).toHaveBeenCalledWith('f-stamp-2');
  });

  it('switches from form mode to PDF preview when all fields + consent are ready but PDF has not rendered yet', async () => {
    harness = createScopedDomHarness();
    const body = harness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    root = createRoot(container as unknown as Element);
    harness.setMountedRoot(root);

    const scrollSpy = vi.fn();
    (FakeDomNode.prototype as unknown as { scrollIntoView: typeof scrollSpy }).scrollIntoView = scrollSpy;

    const dataOnlyView: Extract<PublicSignViewState, { state: 'ready' }> = {
      ...READY_VIEW_MULTI,
      fields: [
        MULTI_FIELD_CEREMONY_FIELDS[0]!,
        MULTI_FIELD_CEREMONY_FIELDS[1]!,
      ],
    };

    await act(async () => {
      root?.render(
        <IntlProvider locale="vi" messages={catalog('vi')}>
          <SignCeremonyReadyView
            {...BASE_NOOP_HANDLERS}
            viewportWidth={375}
            viewState={dataOnlyView}
            answers={{
              'f-mst': { valueText: SYNTHETIC_VALID_MST },
              'f-cccd': { valueText: '079095001234' },
            }}
            consentChecked={true}
            canSubmit={false}
          />
        </IntlProvider>,
      );
    });

    expect(byTestId(container, 'ceremony-mobile-form-sheet')).not.toBeNull();
    expect(byTestId(container, 'mock-pdf-viewer')).toBeNull();

    // Tapping the mobile dock finish button while in form mode switches to PDF preview and scrolls to viewer
    await act(async () => {
      byTestId(container, 'ceremony-mobile-finish-btn')?.dispatchEvent({
        type: 'click',
        button: 0,
        bubbles: true,
        cancelable: true,
      });
    });

    expect(byTestId(container, 'ceremony-mobile-form-sheet')).toBeNull();
    expect(byTestId(container, 'mock-pdf-viewer')).not.toBeNull();
    expect(scrollSpy).toHaveBeenCalled();
    expect(byTestId(container, 'ceremony-field-nav-status')?.textContent).toContain('PDF');
  });
});
