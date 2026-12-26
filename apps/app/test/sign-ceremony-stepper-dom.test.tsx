// SPDX-License-Identifier: AGPL-3.0-only
// Bilingual SSR and mounted DOM interaction tests for Wave 42A sticky 3-step ceremony stepper (#12406).
import { act, type ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { catalog } from '../src/i18n/runtime.ts';
import type { PublicSignField, PublicSignViewState } from '../src/lib/sign-api.ts';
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

const SAMPLE_FIELDS: PublicSignField[] = [
  {
    id: 'f-p1-name',
    fieldType: 'text',
    pageNumber: 1,
    xNorm: 0.1,
    yNorm: 0.2,
    wNorm: 0.25,
    hNorm: 0.05,
    label: 'Họ và tên',
    required: true,
  },
  {
    id: 'f-p2-sig',
    fieldType: 'signature',
    pageNumber: 2,
    xNorm: 0.2,
    yNorm: 0.7,
    wNorm: 0.25,
    hNorm: 0.08,
    label: 'Chữ ký bên B',
    required: true,
  },
];

const READY_VIEW_AI_OFF: Extract<PublicSignViewState, { state: 'ready' }> = {
  state: 'ready',
  orgName: 'Công ty TNHH Minh Anh',
  title: 'Hợp đồng dịch vụ 2026',
  message: null,
  signerName: 'Nguyễn Văn A',
  roleLabel: 'Bên B',
  signerRole: 'signer',
  expiresAt: '2026-12-31T00:00:00.000Z',
  pageCount: 2,
  fields: SAMPLE_FIELDS,
  sharedSummary: null,
};

const READY_VIEW_WITH_SHARED_SUMMARY: Extract<PublicSignViewState, { state: 'ready' }> = {
  ...READY_VIEW_AI_OFF,
  sharedSummary: {
    summaryText: 'Hợp đồng dịch vụ 12 tháng, thanh toán theo 2 đợt nghiệm thu.',
    keyTerms: [
      {
        label: 'Giá trị hợp đồng',
        value: '50.000.000 VND',
        pageNumber: 1,
        quoteExcerpt: 'Tổng giá trị hợp đồng là 50.000.000 VND.',
      },
    ],
  },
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

describe('Wave 42A: SignCeremonyStepper bilingual SSR & mounted DOM interactions (#12406)', () => {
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

  it('renders sticky 3-step stepper in VI and EN with aria-current="step", >=44px targets, and AI-off parity', () => {
    const viHtml = renderLocale(
      <SignCeremonyReadyView
        {...BASE_NOOP_HANDLERS}
        viewState={READY_VIEW_AI_OFF}
        answers={{ 'f-p1-name': { valueText: 'Nguyễn Văn A' } }}
        consentChecked={false}
        canSubmit={false}
      />,
      'vi',
    );

    expect(viHtml).toContain('data-testid="sign-ceremony-stepper"');
    expect(viHtml).toContain('sticky top-2');
    expect(viHtml).toContain('min-h-11');
    expect(viHtml).toContain('aria-current="step"');
    expect(viHtml).toContain('Đọc &amp; đồng ý');
    expect(viHtml).toContain('Điền &amp; ký');
    expect(viHtml).toContain('Xác nhận &amp; gửi');
    expect(viHtml).toContain('1/2');
    expect(viHtml).not.toContain('data-testid="ceremony-stepper-summary-link"');

    const enHtml = renderLocale(
      <SignCeremonyReadyView
        {...BASE_NOOP_HANDLERS}
        viewState={READY_VIEW_WITH_SHARED_SUMMARY}
        answers={{ 'f-p1-name': { valueText: 'Nguyen Van A' } }}
        consentChecked={true}
        canSubmit={false}
      />,
      'en',
    );

    expect(enHtml).toContain('data-active-step="fill"');
    expect(enHtml).toContain('Read &amp; consent');
    expect(enHtml).toContain('Fill &amp; sign');
    expect(enHtml).toContain('Confirm &amp; submit');
    expect(enHtml).toContain('data-testid="ceremony-stepper-summary-link"');
    expect(enHtml).toContain('View summary');
  });

  it('updates active step live and scrolls/focuses consent, summary, next required field, and submit dock on tap', async () => {
    harness = createScopedDomHarness();
    const body = harness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    root = createRoot(container as unknown as Element);
    harness.setMountedRoot(root);

    const onPageChange = vi.fn();
    const onJumpToNext = vi.fn();
    const onOpenPad = vi.fn();
    const scrollSpy = vi.fn();
    (FakeDomNode.prototype as unknown as { scrollIntoView: typeof scrollSpy }).scrollIntoView = scrollSpy;

    const renderView = async (opts: {
      answers: Record<string, { valueText?: string; signaturePngDataUrl?: string }>;
      consentChecked: boolean;
      canSubmit: boolean;
    }) => {
      await act(async () => {
        root?.render(
          <IntlProvider locale="vi" messages={catalog('vi')}>
            <SignCeremonyReadyView
              {...BASE_NOOP_HANDLERS}
              viewState={READY_VIEW_WITH_SHARED_SUMMARY}
              answers={opts.answers}
              consentChecked={opts.consentChecked}
              canSubmit={opts.canSubmit}
              onPageChange={onPageChange}
              onJumpToNext={onJumpToNext}
              onOpenPad={onOpenPad}
            />
          </IntlProvider>,
        );
      });
    };

    // State 1: consent unchecked, 0/2 filled -> Step 1 current
    await renderView({ answers: {}, consentChecked: false, canSubmit: false });
    const step1Btn = byTestId(container, 'ceremony-stepper-step-consent');
    const step2Btn = byTestId(container, 'ceremony-stepper-step-fill');
    const step3Btn = byTestId(container, 'ceremony-stepper-step-submit');
    const summaryLink = byTestId(container, 'ceremony-stepper-summary-link');

    expect(step1Btn?.getAttribute('aria-current')).toBe('step');
    expect(step2Btn?.getAttribute('aria-current')).toBeNull();
    expect(step3Btn?.getAttribute('aria-current')).toBeNull();
    expect(step1Btn?.getAttribute('class') ?? '').toContain('min-h-11');
    expect(step2Btn?.getAttribute('class') ?? '').toContain('min-h-11');
    expect(step3Btn?.getAttribute('class') ?? '').toContain('min-h-11');
    expect(summaryLink?.getAttribute('class') ?? '').toContain('min-h-11');

    // Tap sender-approved summary link -> scrolls & highlights summary section
    await act(async () => {
      summaryLink?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    expect(scrollSpy).toHaveBeenCalled();
    expect(byTestId(container, 'ceremony-field-nav-status')?.textContent).toContain('tóm tắt');

    // Tap Step 1 -> scrolls & highlights consent card
    scrollSpy.mockClear();
    await act(async () => {
      step1Btn?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    expect(scrollSpy).toHaveBeenCalled();
    expect(byTestId(container, 'ceremony-consent-card')?.getAttribute('class') ?? '').toContain('ring-2');
    expect(byTestId(container, 'ceremony-field-nav-status')?.textContent).toContain('đồng ý');

    // Tap Step 3 while canSubmit is false -> scrolls & announces review dock fallback (never lost on disabled button)
    scrollSpy.mockClear();
    await act(async () => {
      step3Btn?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    expect(scrollSpy).toHaveBeenCalled();
    expect(byTestId(container, 'ceremony-submit-dock')?.getAttribute('class') ?? '').toContain('ring-2');
    expect(byTestId(container, 'ceremony-field-nav-status')?.textContent).toContain('cuối trang');

    // State 2: consent ticked, 1/2 filled -> Step 2 current; tapping Step 2 jumps to page 2 signature
    await renderView({
      answers: { 'f-p1-name': { valueText: 'Nguyễn Văn A' } },
      consentChecked: true,
      canSubmit: false,
    });
    expect(byTestId(container, 'ceremony-stepper-step-consent')?.getAttribute('aria-current')).toBeNull();
    expect(byTestId(container, 'ceremony-stepper-step-fill')?.getAttribute('aria-current')).toBe('step');
    expect(byTestId(container, 'ceremony-stepper-badge-fill')?.textContent).toBe('1/2');

    await act(async () => {
      byTestId(container, 'ceremony-stepper-step-fill')?.dispatchEvent({
        type: 'click',
        button: 0,
        bubbles: true,
        cancelable: true,
      });
    });
    expect(onPageChange).toHaveBeenCalledWith(2);
    expect(onOpenPad).toHaveBeenCalledWith('f-p2-sig');
    expect(onJumpToNext).toHaveBeenCalledTimes(1);

    // State 3: consent ticked, 2/2 filled, canSubmit true -> Step 3 current; tapping Step 2 reviews filled fields, Step 3 jumps to submit
    await renderView({
      answers: {
        'f-p1-name': { valueText: 'Nguyễn Văn A' },
        'f-p2-sig': { signaturePngDataUrl: 'data:image/png;base64,AAA' },
      },
      consentChecked: true,
      canSubmit: true,
    });
    expect(byTestId(container, 'ceremony-stepper-step-submit')?.getAttribute('aria-current')).toBe('step');
    expect(byTestId(container, 'ceremony-stepper-badge-fill')?.textContent).toBe('2/2');
    expect(byTestId(container, 'ceremony-stepper-badge-submit')?.textContent).toBe('Sẵn sàng');

    scrollSpy.mockClear();
    await act(async () => {
      byTestId(container, 'ceremony-stepper-step-fill')?.dispatchEvent({
        type: 'click',
        button: 0,
        bubbles: true,
        cancelable: true,
      });
    });
    expect(scrollSpy).toHaveBeenCalled();
    expect(byTestId(container, 'ceremony-field-nav-status')?.textContent).toContain('rà soát');

    scrollSpy.mockClear();
    await act(async () => {
      byTestId(container, 'ceremony-stepper-step-submit')?.dispatchEvent({
        type: 'click',
        button: 0,
        bubbles: true,
        cancelable: true,
      });
    });
    expect(scrollSpy).toHaveBeenCalled();
    expect(byTestId(container, 'ceremony-submit-dock')?.getAttribute('class') ?? '').toContain('ring-2');
    expect(byTestId(container, 'ceremony-field-nav-status')?.textContent).toContain('sẵn sàng gửi');
  });

  it('handles 0-field approver ceremony Step 2 tap by scrolling to the document viewer', async () => {
    harness = createScopedDomHarness();
    const body = harness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    root = createRoot(container as unknown as Element);
    harness.setMountedRoot(root);

    const scrollSpy = vi.fn();
    (FakeDomNode.prototype as unknown as { scrollIntoView: typeof scrollSpy }).scrollIntoView = scrollSpy;

    const approverView: Extract<PublicSignViewState, { state: 'ready' }> = {
      ...READY_VIEW_AI_OFF,
      signerRole: 'approver',
      fields: [],
    };

    await act(async () => {
      root?.render(
        <IntlProvider locale="vi" messages={catalog('vi')}>
          <SignCeremonyReadyView
            {...BASE_NOOP_HANDLERS}
            viewState={approverView}
            answers={{}}
            consentChecked={true}
            canSubmit={true}
          />
        </IntlProvider>,
      );
    });

    expect(byTestId(container, 'ceremony-stepper-step-submit')?.getAttribute('aria-current')).toBe('step');
    expect(byTestId(container, 'ceremony-stepper-badge-fill')?.textContent).toBe('Không cần');

    await act(async () => {
      byTestId(container, 'ceremony-stepper-step-fill')?.dispatchEvent({
        type: 'click',
        button: 0,
        bubbles: true,
        cancelable: true,
      });
    });
    expect(scrollSpy).toHaveBeenCalled();
    expect(byTestId(container, 'ceremony-field-nav-status')?.textContent).toContain('tài liệu');
  });
});
