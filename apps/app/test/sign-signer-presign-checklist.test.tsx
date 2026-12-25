// SPDX-License-Identifier: AGPL-3.0-only
// Unit, bilingual SSR, i18n parity, and mounted DOM tests for Wave 48D External Signer Pre-Sign Checklist Bar (#12782).
import { act, type ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildSignerPreSignChecklistState,
  getReadabilityScaleClassName,
  normalizeReadabilityScale,
  toggleReadabilityScale,
} from '../src/features/sign/signer-presign-checklist.ts';
import { en as enMessages } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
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
    id: 'f-p1-optional',
    fieldType: 'text',
    pageNumber: 1,
    xNorm: 0.1,
    yNorm: 0.35,
    wNorm: 0.25,
    hNorm: 0.05,
    label: 'Ghi chú thêm',
    required: false,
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

const READY_VIEW: Extract<PublicSignViewState, { state: 'ready' }> = {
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

describe('Wave 48D: signer-presign-checklist pure state helper (#12782)', () => {
  it('computes completed vs remaining required fields and targets the next unfilled field', () => {
    const state = buildSignerPreSignChecklistState({
      fields: SAMPLE_FIELDS,
      answers: { 'f-p1-name': { valueText: 'Nguyễn Văn A' } },
      readabilityScale: 100,
    });

    expect(state.totalRequired).toBe(2);
    expect(state.completedRequired).toBe(1);
    expect(state.remainingRequired).toBe(1);
    expect(state.percentComplete).toBe(50);
    expect(state.allRequiredCompleted).toBe(false);
    expect(state.hasRequiredFields).toBe(true);
    expect(state.nextField?.id).toBe('f-p2-sig');
    expect(state.nextFieldPageNumber).toBe(2);
    expect(state.nextFieldLabel).toBe('Chữ ký bên B');
    expect(state.canJumpToNext).toBe(true);
    expect(state.readabilityScale).toBe(100);
    expect(state.isZoomed).toBe(false);
  });

  it('cycles to the next incomplete required field when currentFieldId is provided', () => {
    const state = buildSignerPreSignChecklistState({
      fields: SAMPLE_FIELDS,
      answers: {},
      currentFieldId: 'f-p1-name',
    });

    expect(state.completedRequired).toBe(0);
    expect(state.remainingRequired).toBe(2);
    expect(state.nextField?.id).toBe('f-p2-sig');
  });

  it('marks checklist complete and disables jump when all required fields are filled or in approver mode', () => {
    const completedState = buildSignerPreSignChecklistState({
      fields: SAMPLE_FIELDS,
      answers: {
        'f-p1-name': { valueText: 'Nguyễn Văn A' },
        'f-p2-sig': { signaturePngDataUrl: 'data:image/png;base64,AAAA' },
      },
      readabilityScale: 125,
    });

    expect(completedState.completedRequired).toBe(2);
    expect(completedState.remainingRequired).toBe(0);
    expect(completedState.percentComplete).toBe(100);
    expect(completedState.allRequiredCompleted).toBe(true);
    expect(completedState.nextField).toBeNull();
    expect(completedState.canJumpToNext).toBe(false);
    expect(completedState.isZoomed).toBe(true);

    const approverState = buildSignerPreSignChecklistState({
      fields: SAMPLE_FIELDS,
      answers: {},
      isApproverCeremony: true,
    });
    expect(approverState.canJumpToNext).toBe(false);

    const emptyState = buildSignerPreSignChecklistState({
      fields: [SAMPLE_FIELDS[1]!],
      answers: {},
    });
    expect(emptyState.hasRequiredFields).toBe(false);
    expect(emptyState.allRequiredCompleted).toBe(true);
    expect(emptyState.canJumpToNext).toBe(false);
  });

  it('flags optional validated text field with invalid value as needing attention and keeps jump enabled', () => {
    const fieldsWithOptionalEmail: PublicSignField[] = [
      ...SAMPLE_FIELDS,
      {
        id: 'f-p2-opt-email',
        fieldType: 'text',
        pageNumber: 2,
        xNorm: 0.2,
        yNorm: 0.85,
        wNorm: 0.3,
        hNorm: 0.05,
        label: 'Email bổ sung',
        required: false,
        validation: { preset: 'email' },
      },
    ];
    const state = buildSignerPreSignChecklistState({
      fields: fieldsWithOptionalEmail,
      answers: {
        'f-p1-name': { valueText: 'Nguyễn Văn A' },
        'f-p2-sig': { signaturePngDataUrl: 'data:image/png;base64,AAAA' },
        'f-p2-opt-email': { valueText: 'not-an-email' },
      },
    });

    expect(state.completedRequired).toBe(2);
    expect(state.remainingRequired).toBe(0);
    expect(state.needsFixCount).toBe(1);
    expect(state.allRequiredCompleted).toBe(false);
    expect(state.canJumpToNext).toBe(true);
    expect(state.nextField?.id).toBe('f-p2-opt-email');
  });

  it('normalizes, toggles, and maps readability scale classes deterministically', () => {
    expect(normalizeReadabilityScale(125)).toBe(125);
    expect(normalizeReadabilityScale('125')).toBe(125);
    expect(normalizeReadabilityScale(100)).toBe(100);
    expect(normalizeReadabilityScale(200)).toBe(100);
    expect(normalizeReadabilityScale(undefined)).toBe(100);

    expect(toggleReadabilityScale(100)).toBe(125);
    expect(toggleReadabilityScale(125)).toBe(100);

    expect(getReadabilityScaleClassName(100)).toBe('');
    expect(getReadabilityScaleClassName(125)).toContain('[&_.text-xs]:text-[0.9375rem]');
    expect(getReadabilityScaleClassName(125)).toContain("sm:[&_[class~='sm:text-sm']]:text-[1.09375rem]");
    expect(getReadabilityScaleClassName(125)).toContain("sm:[&_[class~='sm:text-base']]:text-[1.25rem]");
  });
});

describe('Wave 48D: presignChecklist i18n parity & constraints (#12782)', () => {
  it('maintains exact EN/VI key parity, zero em/en dashes, and <= 140 chars per key', () => {
    const enGroup = enMessages.sign.ceremony.presignChecklist;
    const viGroup = viMessages.sign.ceremony.presignChecklist;

    expect(Object.keys(enGroup).sort()).toEqual(Object.keys(viGroup).sort());

    for (const [key, value] of Object.entries(enGroup)) {
      expect(value.length, `en.${key} exceeds 140 chars`).toBeLessThanOrEqual(140);
      expect(value, `en.${key} contains em/en dash`).not.toMatch(/[—–]/);
    }
    for (const [key, value] of Object.entries(viGroup)) {
      expect(value.length, `vi.${key} exceeds 140 chars`).toBeLessThanOrEqual(140);
      expect(value, `vi.${key} contains em/en dash`).not.toMatch(/[—–]/);
    }
  });
});

describe('Wave 48D: SignerPreSignChecklistBar bilingual SSR & DOM interactions (#12782)', () => {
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

  it('renders checklist bar in VI and EN with min-h-11 targets, mobile wrapping, and zero org PII leakage', () => {
    const viHtml = renderLocale(
      <SignCeremonyReadyView
        {...BASE_NOOP_HANDLERS}
        viewState={READY_VIEW}
        answers={{ 'f-p1-name': { valueText: 'Nguyễn Văn A' } }}
        consentChecked={false}
        canSubmit={false}
      />,
      'vi',
    );

    expect(viHtml).toContain('data-testid="signer-presign-checklist-bar"');
    expect(viHtml).toContain('1/2 ô bắt buộc · còn 1');
    expect(viHtml).toContain('Tới ô tiếp theo');
    expect(viHtml).toContain('100%');
    expect(viHtml).toContain('125%');
    expect(viHtml).toContain('Niêm phong SHA-256');
    expect(viHtml).toContain('min-h-11');
    expect(viHtml).toContain('[overflow-wrap:anywhere]');
    expect(viHtml).not.toContain('org-alpha');

    const enHtml = renderLocale(
      <SignCeremonyReadyView
        {...BASE_NOOP_HANDLERS}
        viewState={READY_VIEW}
        answers={{
          'f-p1-name': { valueText: 'Nguyen Van A' },
          'f-p2-sig': { signaturePngDataUrl: 'data:image/png;base64,AAAA' },
        }}
        consentChecked={true}
        canSubmit={true}
      />,
      'en',
    );

    expect(enHtml).toContain('2/2 required complete');
    expect(enHtml).toContain('SHA-256 seal');
    expect(enHtml).not.toContain('data-testid="presign-checklist-jump-btn"');
  });

  it('handles 1-tap field jump, 100%/125% readability toggle, and SHA-256 seal popover open/close', async () => {
    harness = createScopedDomHarness();
    const body = harness.installScopedDom();
    const dispatchWindowKeydown = installWindowKeydownDispatcher();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    root = createRoot(container as unknown as Element);
    harness.setMountedRoot(root);

    const onJumpToNext = vi.fn();
    const onOpenPad = vi.fn();
    const onPageChange = vi.fn();
    const scrollSpy = vi.fn();
    (FakeDomNode.prototype as unknown as { scrollIntoView: typeof scrollSpy }).scrollIntoView = scrollSpy;

    await act(async () => {
      root?.render(
        <IntlProvider locale="vi" messages={catalog('vi')}>
          <SignCeremonyReadyView
            {...BASE_NOOP_HANDLERS}
            viewState={READY_VIEW}
            answers={{ 'f-p1-name': { valueText: 'Nguyễn Văn A' } }}
            consentChecked={false}
            canSubmit={false}
            onJumpToNext={onJumpToNext}
            onOpenPad={onOpenPad}
            onPageChange={onPageChange}
          />
        </IntlProvider>,
      );
    });

    const readyRoot = byTestId(container, 'sign-ceremony-ready');
    const bar = byTestId(container, 'signer-presign-checklist-bar');
    const jumpBtn = byTestId(container, 'presign-checklist-jump-btn');
    const zoom100Btn = byTestId(container, 'presign-checklist-zoom-100');
    const zoom125Btn = byTestId(container, 'presign-checklist-zoom-125');
    const sealToggleBtn = byTestId(container, 'presign-checklist-seal-toggle');

    expect(readyRoot?.getAttribute('data-readability-scale')).toBe('100');
    expect(bar?.getAttribute('data-readability-scale')).toBe('100');
    expect(jumpBtn?.getAttribute('class') ?? '').toContain('min-h-11');
    expect(zoom100Btn?.getAttribute('aria-pressed')).toBe('true');
    expect(zoom125Btn?.getAttribute('aria-pressed')).toBe('false');
    expect(sealToggleBtn?.getAttribute('aria-expanded')).toBe('false');
    expect(byTestId(container, 'presign-checklist-seal-popover')).toBeNull();

    // 1-tap jump pill jumps to the next unfilled required field (f-p2-sig on page 2)
    await act(async () => {
      jumpBtn?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    expect(onJumpToNext).toHaveBeenCalledTimes(1);
    expect(onOpenPad).toHaveBeenCalledWith('f-p2-sig');
    expect(onPageChange).toHaveBeenCalledWith(2);

    // Toggle readability zoom to 125%
    await act(async () => {
      zoom125Btn?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    expect(readyRoot?.getAttribute('data-readability-scale')).toBe('125');
    expect(readyRoot?.getAttribute('class') ?? '').toContain('text-[1.09375rem]');
    expect(zoom125Btn?.getAttribute('aria-pressed')).toBe('true');
    expect(zoom100Btn?.getAttribute('aria-pressed')).toBe('false');

    // Toggle back to 100%
    await act(async () => {
      zoom100Btn?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    expect(readyRoot?.getAttribute('data-readability-scale')).toBe('100');
    expect(zoom100Btn?.getAttribute('aria-pressed')).toBe('true');

    // Open SHA-256 seal explanation popover
    await act(async () => {
      sealToggleBtn?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    expect(sealToggleBtn?.getAttribute('aria-expanded')).toBe('true');
    const popover = byTestId(container, 'presign-checklist-seal-popover');
    expect(popover).not.toBeNull();
    expect(popover?.textContent).toContain('SHA-256');
    expect(popover?.textContent).not.toContain('org-alpha');

    // Close via close button
    const closeBtn = byTestId(container, 'presign-checklist-seal-close');
    expect(closeBtn?.getAttribute('class') ?? '').toContain('min-h-11');
    await act(async () => {
      closeBtn?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    expect(sealToggleBtn?.getAttribute('aria-expanded')).toBe('false');
    expect(byTestId(container, 'presign-checklist-seal-popover')).toBeNull();

    // Re-open and close via Escape key
    await act(async () => {
      sealToggleBtn?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    expect(byTestId(container, 'presign-checklist-seal-popover')).not.toBeNull();
    let escapePrevented = false;
    await act(async () => {
      dispatchWindowKeydown({
        type: 'keydown',
        key: 'Escape',
        defaultPrevented: false,
        preventDefault: () => {
          escapePrevented = true;
        },
      });
    });
    expect(escapePrevented).toBe(true);
    expect(sealToggleBtn?.getAttribute('aria-expanded')).toBe('false');
    expect(byTestId(container, 'presign-checklist-seal-popover')).toBeNull();
  });
});
