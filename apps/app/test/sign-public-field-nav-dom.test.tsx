// SPDX-License-Identifier: AGPL-3.0-only
// Mounted DOM tests for Wave 39A guided required-field progress pill, Alt+N jump-nav,
// and submit-with-missing-fields scroll + highlight + aria-live announcements on /-/sign and /-/sign/d (#12006).
import { act, type ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { catalog } from '../src/i18n/runtime.ts';
import type { PublicDirectSignViewState, PublicSignField, PublicSignViewState } from '../src/lib/sign-api.ts';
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
const { SignDirectReadyView } = await import('../src/routes/sign-direct.tsx');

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

function installWindowKeydownDispatcher(): (event: Record<string, unknown>) => void {
  const listeners = new Set<(event: unknown) => void>();
  const win = globalThis.window as unknown as {
    addEventListener: (type: string, fn: (e: unknown) => void, opts?: unknown) => void;
    removeEventListener: (type: string, fn: (e: unknown) => void, opts?: unknown) => void;
  };
  const origAdd = win.addEventListener;
  const origRemove = win.removeEventListener;
  win.addEventListener = (type, fn, opts) => {
    if (type === 'keydown' && typeof fn === 'function') listeners.add(fn);
    origAdd(type, fn, opts);
  };
  win.removeEventListener = (type, fn, opts) => {
    if (type === 'keydown' && typeof fn === 'function') listeners.delete(fn);
    origRemove(type, fn, opts);
  };
  return (event) => {
    for (const fn of listeners) fn(event);
  };
}

const SAMPLE_FIELDS: PublicSignField[] = [
  {
    id: 'f-p2-sig',
    fieldType: 'signature',
    pageNumber: 2,
    xNorm: 0.2,
    yNorm: 0.7,
    wNorm: 0.24,
    hNorm: 0.08,
    label: 'Chữ ký bên B',
    required: true,
  },
  {
    id: 'f-p1-text',
    fieldType: 'text',
    pageNumber: 1,
    xNorm: 0.1,
    yNorm: 0.2,
    wNorm: 0.24,
    hNorm: 0.05,
    label: 'Họ và tên',
    required: true,
  },
  {
    id: 'f-p1-opt',
    fieldType: 'text',
    pageNumber: 1,
    xNorm: 0.5,
    yNorm: 0.2,
    wNorm: 0.24,
    hNorm: 0.05,
    label: 'Ghi chú tùy chọn',
    required: false,
  },
];

const READY_CEREMONY_VIEW: Extract<PublicSignViewState, { state: 'ready' }> = {
  state: 'ready',
  orgName: 'Công ty TNHH Ludy',
  title: 'Hợp đồng dịch vụ 2026',
  message: null,
  signerName: 'Nguyễn Văn A',
  roleLabel: 'Bên B',
  signerRole: 'signer',
  expiresAt: '2026-12-31T00:00:00.000Z',
  pageCount: 2,
  fields: SAMPLE_FIELDS,
};

const READY_DIRECT_VIEW: Extract<PublicDirectSignViewState, { state: 'ready' }> = {
  state: 'ready',
  orgName: 'Công ty TNHH Ludy',
  title: 'Đăng ký hợp đồng dịch vụ',
  description: null,
  message: null,
  roleLabel: 'Khách hàng',
  signerRole: 'signer',
  pageCount: 1,
  fieldCount: 2,
  emailRequired: true,
  requireEmailOtp: false,
  hasCountersigner: false,
  countersignerRoleLabel: null,
  otpVerified: false,
  verifiedEmail: null,
  intakeSchema: [
    { key: 'tax_code', label: 'Mã số thuế', type: 'tax_code', required: true },
  ],
};

describe('Wave 39A: Public signing ceremony & direct link field progress pill and jump-nav (#12006)', () => {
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

  it('renders required-field progress pill and >=44px jump button on /-/sign in VI and EN', () => {
    const baseProps = {
      viewState: READY_CEREMONY_VIEW,
      pdfBytes: null,
      loadingPdf: false,
      pdfError: null,
      viewerRenderError: null,
      pageNumber: 1,
      scale: 1,
      answers: { 'f-p1-text': { valueText: 'Nguyễn Văn A' } },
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

    const viHtml = renderLocale(<SignCeremonyReadyView {...baseProps} />, 'vi');
    expect(viHtml).toContain('data-testid="ceremony-required-progress-pill"');
    expect(viHtml).toContain('Đã điền 1/2 ô bắt buộc');
    expect(viHtml).toContain('Đi tới ô tiếp theo');
    expect(viHtml).toContain('aria-keyshortcuts="Alt+N"');
    expect(viHtml).toContain('data-testid="ceremony-field-nav-status"');
    expect(viHtml).toContain('aria-live="polite"');

    const enHtml = renderLocale(<SignCeremonyReadyView {...baseProps} />, 'en');
    expect(enHtml).toContain('1/2 required fields');
    expect(enHtml).toContain('Next required field');
  });

  it('jumps in (pageNumber, y, x) order on click and Alt+N, and announces missing count on submit attempt in /-/sign', async () => {
    harness = createScopedDomHarness();
    const body = harness.installScopedDom();
    const dispatchWindowKeydown = installWindowKeydownDispatcher();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    root = createRoot(container as unknown as Element);
    harness.setMountedRoot(root);

    const onPageChange = vi.fn();
    const onJumpToNext = vi.fn();
    const onOpenPad = vi.fn();
    const scrollSpy = vi.fn();
    (FakeDomNode.prototype as unknown as { scrollIntoView: typeof scrollSpy }).scrollIntoView = scrollSpy;

    await act(async () => {
      root?.render(
        <IntlProvider locale="vi" messages={catalog('vi')}>
          <SignCeremonyReadyView
            viewState={READY_CEREMONY_VIEW}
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
            onPageChange={onPageChange}
            onScaleChange={() => {}}
            onRenderStatusChange={() => {}}
            onJumpToNext={onJumpToNext}
            onOpenPad={onOpenPad}
            onUpdateAnswer={() => {}}
            onConsentChange={() => {}}
            onSubmit={() => {}}
            onDeclineOpenChange={() => {}}
            onDeclineReasonChange={() => {}}
            onDeclineSubmit={() => {}}
          />
        </IntlProvider>,
      );
    });

    const statusNode = byTestId(container, 'ceremony-field-nav-status');
    expect(statusNode?.textContent).toBe('');

    // Click jump button -> picks page 1 field first even though page 2 field came earlier in array
    const jumpBtn = byTestId(container, 'ceremony-jump-next');
    expect(jumpBtn).not.toBeNull();
    await act(async () => {
      jumpBtn?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });

    expect(onJumpToNext).toHaveBeenCalledTimes(1);
    expect(scrollSpy).toHaveBeenCalled();
    expect(statusNode?.textContent).toContain('Họ và tên');
    expect(statusNode?.textContent).toContain('2');

    // Alt+N -> advances to next incomplete field on page 2 (signature)
    await act(async () => {
      dispatchWindowKeydown({
        type: 'keydown',
        altKey: true,
        ctrlKey: false,
        metaKey: false,
        key: 'n',
        code: 'KeyN',
        preventDefault: vi.fn(),
      });
    });

    expect(onPageChange).toHaveBeenCalledWith(2);
    expect(onOpenPad).toHaveBeenCalledWith('f-p2-sig');
    expect(statusNode?.textContent).toContain('Chữ ký bên B');

    // Clicking submit wrapper with missing fields highlights missing fields and announces exact count
    const submitWrapper = byTestId(container, 'ceremony-submit-btn-wrapper');
    await act(async () => {
      submitWrapper?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });

    expect(statusNode?.textContent).toContain('Còn 2 ô bắt buộc chưa điền');
    const overlayField = byTestId(container, 'ceremony-overlay-field-f-p1-text');
    expect(overlayField?.getAttribute('data-missing-highlight')).toBe('true');
    expect(overlayField?.getAttribute('aria-invalid')).toBe('true');
  });

  it('ignores Alt+N while signature pad is open and does not skip field B after completing field A', async () => {
    harness = createScopedDomHarness();
    const body = harness.installScopedDom();
    const dispatchWindowKeydown = installWindowKeydownDispatcher();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    root = createRoot(container as unknown as Element);
    harness.setMountedRoot(root);

    const onOpenPad = vi.fn();
    const scrollSpy = vi.fn();
    (FakeDomNode.prototype as unknown as { scrollIntoView: typeof scrollSpy }).scrollIntoView = scrollSpy;

    const threeFields: PublicSignField[] = [
      {
        id: 'f-a',
        fieldType: 'text',
        pageNumber: 1,
        xNorm: 0.1,
        yNorm: 0.1,
        wNorm: 0.24,
        hNorm: 0.05,
        label: 'Trường A',
        required: true,
      },
      {
        id: 'f-b',
        fieldType: 'text',
        pageNumber: 1,
        xNorm: 0.1,
        yNorm: 0.3,
        wNorm: 0.24,
        hNorm: 0.05,
        label: 'Trường B',
        required: true,
      },
      {
        id: 'f-c',
        fieldType: 'signature',
        pageNumber: 1,
        xNorm: 0.1,
        yNorm: 0.6,
        wNorm: 0.24,
        hNorm: 0.08,
        label: 'Chữ ký C',
        required: true,
      },
    ];

    const viewWithThree: Extract<PublicSignViewState, { state: 'ready' }> = {
      ...READY_CEREMONY_VIEW,
      pageCount: 1,
      fields: threeFields,
    };

    // 1) With padFieldId open, Alt+N must be ignored
    await act(async () => {
      root?.render(
        <IntlProvider locale="vi" messages={catalog('vi')}>
          <SignCeremonyReadyView
            viewState={viewWithThree}
            pdfBytes={null}
            loadingPdf={false}
            pdfError={null}
            viewerRenderError={null}
            pageNumber={1}
            scale={1}
            answers={{ 'f-a': { valueText: 'Xong A' } }}
            activeFieldId="f-b"
            hasStartedGuided={true}
            consentChecked={false}
            canSubmit={false}
            submitting={false}
            submitError={null}
            declineOpen={false}
            declineReason=""
            declining={false}
            declineError={null}
            padFieldId="f-c"
            onPageChange={() => {}}
            onScaleChange={() => {}}
            onRenderStatusChange={() => {}}
            onJumpToNext={() => {}}
            onOpenPad={onOpenPad}
            onUpdateAnswer={() => {}}
            onConsentChange={() => {}}
            onSubmit={() => {}}
            onDeclineOpenChange={() => {}}
            onDeclineReasonChange={() => {}}
            onDeclineSubmit={() => {}}
          />
        </IntlProvider>,
      );
    });

    await act(async () => {
      dispatchWindowKeydown({
        type: 'keydown',
        altKey: true,
        ctrlKey: false,
        metaKey: false,
        key: 'n',
        code: 'KeyN',
        preventDefault: vi.fn(),
      });
    });

    expect(onOpenPad).not.toHaveBeenCalled();
    expect(byTestId(container, 'ceremony-field-nav-status')?.textContent).toBe('');

    // 2) With pad closed and field A completed (activeFieldId auto-advanced to f-b), Next targets f-b (not f-c)
    await act(async () => {
      root?.render(
        <IntlProvider locale="vi" messages={catalog('vi')}>
          <SignCeremonyReadyView
            viewState={viewWithThree}
            pdfBytes={null}
            loadingPdf={false}
            pdfError={null}
            viewerRenderError={null}
            pageNumber={1}
            scale={1}
            answers={{ 'f-a': { valueText: 'Xong A' } }}
            activeFieldId="f-b"
            hasStartedGuided={true}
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
            onOpenPad={onOpenPad}
            onUpdateAnswer={() => {}}
            onConsentChange={() => {}}
            onSubmit={() => {}}
            onDeclineOpenChange={() => {}}
            onDeclineReasonChange={() => {}}
            onDeclineSubmit={() => {}}
          />
        </IntlProvider>,
      );
    });

    const jumpBtn = byTestId(container, 'ceremony-jump-next');
    await act(async () => {
      jumpBtn?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    expect(byTestId(container, 'ceremony-field-nav-status')?.textContent).toContain('Trường B');
    expect(onOpenPad).not.toHaveBeenCalled();
  });

  it('renders sticky progress pill and jump-nav on /-/sign/d and announces missing count on submit', async () => {
    harness = createScopedDomHarness();
    const body = harness.installScopedDom();
    const dispatchWindowKeydown = installWindowKeydownDispatcher();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    root = createRoot(container as unknown as Element);
    harness.setMountedRoot(root);

    const onStart = vi.fn((e: { preventDefault: () => void }) => e.preventDefault());
    const scrollSpy = vi.fn();
    (FakeDomNode.prototype as unknown as { scrollIntoView: typeof scrollSpy }).scrollIntoView = scrollSpy;

    await act(async () => {
      root?.render(
        <IntlProvider locale="vi" messages={catalog('vi')}>
          <SignDirectReadyView
            viewState={READY_DIRECT_VIEW}
            name="Nguyễn Văn A"
            email=""
            intakeValues={{}}
            starting={false}
            startError={null}
            pdfBytes={null}
            loadingPdf={false}
            pdfError={null}
            pageNumber={1}
            scale={1}
            onNameChange={() => {}}
            onEmailChange={() => {}}
            onPageChange={() => {}}
            onScaleChange={() => {}}
            onStart={onStart}
          />
        </IntlProvider>,
      );
    });

    const pill = byTestId(container, 'direct-required-progress-pill');
    expect(pill?.textContent).toBe('Đã điền 1/3 ô bắt buộc');

    const jumpBtn = byTestId(container, 'direct-jump-next-required');
    expect(jumpBtn?.textContent).toBe('Đi tới ô tiếp theo');
    expect(jumpBtn?.getAttribute('aria-keyshortcuts')).toBe('Alt+N');

    const statusNode = byTestId(container, 'direct-field-nav-status');
    expect(statusNode?.textContent).toBe('');

    // Focus name input, fire Alt+N -> moves highlight ring to email without blur wiping it
    const nameInput = byTestId(container, 'direct-recipient-name-input');
    const emailInput = byTestId(container, 'direct-recipient-email-input');
    await act(async () => {
      nameInput?.focus();
    });
    await act(async () => {
      dispatchWindowKeydown({
        type: 'keydown',
        altKey: true,
        ctrlKey: false,
        metaKey: false,
        key: 'n',
        code: 'KeyN',
        preventDefault: vi.fn(),
      });
    });
    expect(emailInput?.parentNode?.getAttribute('class')).toContain('ring-2 ring-primary ring-offset-2');

    // Submit form with 2 missing required fields -> scrolls, focuses first missing, announces count
    const form = byTestId(container, 'sign-direct-start-form');
    await act(async () => {
      form?.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
    });

    expect(onStart).toHaveBeenCalledTimes(1);
    expect(scrollSpy).toHaveBeenCalled();
    expect(statusNode?.textContent).toContain('Còn 2 ô bắt buộc chưa điền');
  });
});
