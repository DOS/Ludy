// SPDX-License-Identifier: AGPL-3.0-only
// Unit & SSR tests for Saved Member Signature Title & Department Caption Composer (#12486).
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import {
  SIGN_SIGNATURE_PNG_MAX_BYTES,
  SIGN_SIGNATURE_PNG_MAX_HEIGHT,
  SIGN_SIGNATURE_PNG_MAX_WIDTH,
} from '@ludy/kernel-contract';
import { SignaturePadModal } from '../src/components/sign/signature-pad-modal.tsx';
import {
  SIGNATURE_CAPTION_BAND_HEIGHT,
  SIGNATURE_CAPTION_MAX_CHARS,
  SIGNATURE_CAPTION_MIN_FONT_PX,
  composeSignatureCaption,
  computeSignatureCaptionLayout,
  encodeCanvasWithinSignatureCap,
  renderCaptionBandToContext,
  sanitizeSignatureCaption,
  strokesWithCaptionToPngDataUrl,
  typedTextWithCaptionToPngDataUrl,
  type CaptionCanvasContext2D,
} from '../src/features/sign/signature-caption.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { SIGNATURE_CANVAS_HEIGHT, SIGNATURE_CANVAS_WIDTH } from '../src/lib/sign-signature.ts';
import { SignMemberSignaturesAndStampsSection } from '../src/routes/sign-settings.tsx';

vi.mock('@tanstack/react-router', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  Link: ({ children, to }: { children?: ReactNode; to: string }) => createElement('a', { href: to }, children),
  useParams: () => ({ slug: 'acme' }),
  useNavigate: () => vi.fn(),
}));

vi.mock('@ludy/ui/components/dialog', async () => {
  const { createElement: h } = await import('react');
  const wrap =
    (tag: string) =>
    ({
      children,
      className,
      ...rest
    }: { children?: ReactNode | undefined; className?: string } & Record<string, unknown>) =>
      h(
        tag,
        {
          ...(className ? { className } : {}),
          ...(typeof rest['data-testid'] === 'string' ? { 'data-testid': rest['data-testid'] } : {}),
        },
        children,
      );
  return {
    Dialog: ({ open = true, children }: { open?: boolean; children?: ReactNode }) =>
      open ? h('div', { 'data-slot': 'dialog' }, children) : null,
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
  return {
    orpc: {
      ai: {
        meter: {
          queryOptions: () => ({
            queryKey: ['ai', 'meter'],
            queryFn: () => Promise.reject(new Error('not fetched in static render')),
          }),
        },
      },
      org: {
        get: {
          queryOptions: () => ({
            queryKey: ['org', 'get'],
            queryFn: () => Promise.reject(new Error('not fetched in static render')),
          }),
        },
      },
    },
    queryClient: new QC(),
    client: {},
    clientForOrg: () => ({}),
    orglessClient: {},
    getCurrentOrg: () => 'acme',
    uploadFiles: vi.fn(),
    fetchFile: vi.fn(),
    errorMessage: (e: unknown) => String(e),
    isStepUpRequired: () => false,
  };
});

const TINY_PNG_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

function renderLocale(node: ReactNode, locale: 'vi' | 'en' = 'vi'): string {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return renderToStaticMarkup(
    createElement(
      IntlProvider,
      { locale, messages: catalog(locale), timeZone: 'Asia/Ho_Chi_Minh' },
      createElement(QueryClientProvider, { client: qc }, node),
    ),
  );
}

describe('signature-caption pure helpers (#12486)', () => {
  it('sanitizes control characters, bidi overrides, and whitespace while preserving Vietnamese diacritics', () => {
    const nfdVietnamese = 'Ke\u0302\u0301 toa\u0301n tru\u031bo\u031b\u0309ng - Pho\u0300ng Ta\u0300i chi\u0301nh';
    expect(sanitizeSignatureCaption(nfdVietnamese)).toBe('Kế toán trưởng - Phòng Tài chính');

    expect(
      sanitizeSignatureCaption('  \u0000Giám đốc\t\n\r\u202E - \u200BPhòng Kinh doanh\uFEFF  '),
    ).toBe('Giám đốc - Phòng Kinh doanh');

    expect(sanitizeSignatureCaption('   \n\t\u0007  ')).toBe('');
    expect(sanitizeSignatureCaption('')).toBe('');
  });

  it('bounds caption length strictly to 80 Unicode characters', () => {
    const longInput = 'Trưởng phòng Kế toán và Tài chính doanh nghiệp khu vực miền Nam tại Thành phố Hồ Chí Minh';
    const sanitized = sanitizeSignatureCaption(longInput);
    expect(Array.from(sanitized).length).toBeLessThanOrEqual(SIGNATURE_CAPTION_MAX_CHARS);
    expect(sanitized.startsWith('Trưởng phòng Kế toán')).toBe(true);
  });

  it('composes optional title and department parts cleanly', () => {
    expect(composeSignatureCaption('Kế toán trưởng', 'Phòng Tài chính')).toBe(
      'Kế toán trưởng - Phòng Tài chính',
    );
    expect(composeSignatureCaption('Giám đốc điều hành', '')).toBe('Giám đốc điều hành');
    expect(composeSignatureCaption('', 'Phòng Nhân sự')).toBe('Phòng Nhân sự');
    expect(composeSignatureCaption('   ', null)).toBe('');
  });

  it('computes canvas layout with and without caption within PNG dimension bounds', () => {
    const emptyLayout = computeSignatureCaptionLayout({ caption: '' });
    expect(emptyLayout.hasCaption).toBe(false);
    expect(emptyLayout.width).toBe(SIGNATURE_CANVAS_WIDTH);
    expect(emptyLayout.height).toBe(SIGNATURE_CANVAS_HEIGHT);
    expect(emptyLayout.dividerY).toBeNull();
    expect(emptyLayout.captionCenterY).toBeNull();

    const captionLayout = computeSignatureCaptionLayout({
      caption: 'Kế toán trưởng - Phòng Tài chính',
    });
    expect(captionLayout.hasCaption).toBe(true);
    expect(captionLayout.width).toBe(SIGNATURE_CANVAS_WIDTH);
    expect(captionLayout.signatureHeight).toBe(SIGNATURE_CANVAS_HEIGHT);
    expect(captionLayout.height).toBe(SIGNATURE_CANVAS_HEIGHT + SIGNATURE_CAPTION_BAND_HEIGHT);
    expect(captionLayout.width).toBeLessThanOrEqual(SIGN_SIGNATURE_PNG_MAX_WIDTH);
    expect(captionLayout.height).toBeLessThanOrEqual(SIGN_SIGNATURE_PNG_MAX_HEIGHT);
    expect(captionLayout.dividerY).toBeGreaterThan(SIGNATURE_CANVAS_HEIGHT);
    expect(captionLayout.captionCenterY).toBeGreaterThan(captionLayout.dividerY ?? 0);

    const cappedHeightLayout = computeSignatureCaptionLayout({
      caption: 'Tổng Giám đốc',
      signatureHeight: SIGN_SIGNATURE_PNG_MAX_HEIGHT,
    });
    expect(cappedHeightLayout.height).toBeLessThanOrEqual(SIGN_SIGNATURE_PNG_MAX_HEIGHT);
    expect(cappedHeightLayout.signatureHeight).toBeLessThan(cappedHeightLayout.height);
  });

  it('renders divider and fits caption text within captionMaxWidth on 2D context', () => {
    const fillTextCalls: Array<{ text: string; x: number; y: number; maxWidth?: number | undefined }> = [];
    const fontsUsed: string[] = [];
    let strokeCalls = 0;

    const mockCtx: CaptionCanvasContext2D = {
      save: () => {},
      restore: () => {},
      beginPath: () => {},
      moveTo: () => {},
      lineTo: () => {},
      stroke: () => {
        strokeCalls += 1;
      },
      fillText: (text, x, y, maxWidth) => {
        fillTextCalls.push({ text, x, y, maxWidth });
      },
      measureText: () => ({ width: 600 }),
      strokeStyle: '',
      fillStyle: '',
      lineWidth: 1,
      globalAlpha: 1,
      set font(value: string) {
        fontsUsed.push(value);
      },
      get font() {
        return fontsUsed[fontsUsed.length - 1] ?? '';
      },
      textAlign: 'start',
      textBaseline: 'alphabetic',
    };

    const emptyLayout = computeSignatureCaptionLayout({ caption: '' });
    renderCaptionBandToContext(mockCtx, emptyLayout);
    expect(strokeCalls).toBe(0);
    expect(fillTextCalls).toHaveLength(0);

    const layout = computeSignatureCaptionLayout({
      caption: 'Kế toán trưởng - Phòng Tài chính Kế toán Tổng hợp',
    });
    renderCaptionBandToContext(mockCtx, layout);
    expect(strokeCalls).toBe(1);
    expect(fillTextCalls).toHaveLength(1);
    expect(fillTextCalls[0]).toEqual({
      text: 'Kế toán trưởng - Phòng Tài chính Kế toán Tổng hợp',
      x: layout.width / 2,
      y: layout.captionCenterY,
      maxWidth: layout.captionMaxWidth,
    });
    expect(fontsUsed[fontsUsed.length - 1]).toContain(`${SIGNATURE_CAPTION_MIN_FONT_PX}px`);
  });

  it('validates PNG cap in encodeCanvasWithinSignatureCap', () => {
    const validCanvas = {
      width: 480,
      height: 216,
      toDataURL: () => TINY_PNG_DATA_URL,
    } as unknown as HTMLCanvasElement;
    expect(encodeCanvasWithinSignatureCap(validCanvas, SIGN_SIGNATURE_PNG_MAX_BYTES)).toBe(TINY_PNG_DATA_URL);

    const oversizedCanvas = {
      width: 480,
      height: 216,
      toDataURL: () => `data:image/png;base64,${'A'.repeat(400_000)}`,
    } as unknown as HTMLCanvasElement;
    expect(encodeCanvasWithinSignatureCap(oversizedCanvas, SIGN_SIGNATURE_PNG_MAX_BYTES)).toBeNull();
  });

  it('composes drawn and typed signatures with caption on 480x216 canvas and downscales oversized PNGs', () => {
    const createdCanvases: Array<{
      width: number;
      height: number;
      fillTexts: string[];
      drawImageCalls: number;
      strokeCalls: number;
    }> = [];
    let encodeCalls = 0;

    const makeMockCanvas = (failFirstEncode: boolean) => {
      const state = {
        width: 0,
        height: 0,
        fillTexts: [] as string[],
        drawImageCalls: 0,
        strokeCalls: 0,
      };
      createdCanvases.push(state);
      const ctx = {
        save: () => {},
        restore: () => {},
        setTransform: () => {},
        clearRect: () => {},
        beginPath: () => {},
        moveTo: () => {},
        lineTo: () => {},
        quadraticCurveTo: () => {},
        arc: () => {},
        fill: () => {},
        stroke: () => {
          state.strokeCalls += 1;
        },
        drawImage: () => {
          state.drawImageCalls += 1;
        },
        fillText: (text: string) => {
          state.fillTexts.push(text);
        },
        measureText: (text: string) => ({ width: text.length * 6 }),
        strokeStyle: '',
        fillStyle: '',
        lineWidth: 1,
        lineCap: 'round',
        lineJoin: 'round',
        globalAlpha: 1,
        font: '',
        textAlign: 'center',
        textBaseline: 'middle',
      };
      return {
        get width() {
          return state.width;
        },
        set width(v: number) {
          state.width = v;
        },
        get height() {
          return state.height;
        },
        set height(v: number) {
          state.height = v;
        },
        getContext: () => ctx,
        toDataURL: () => {
          encodeCalls += 1;
          if (failFirstEncode && encodeCalls === 1) {
            return `data:image/png;base64,${'A'.repeat(400_000)}`;
          }
          return TINY_PNG_DATA_URL;
        },
      };
    };

    try {
      vi.stubGlobal('document', {
        createElement: () => makeMockCanvas(false),
      });

      const drawnUrl = strokesWithCaptionToPngDataUrl(
        [
          [
            { x: 10, y: 20 },
            { x: 120, y: 90 },
          ],
        ],
        'Kế toán trưởng - Phòng Tài chính',
      );
      expect(drawnUrl).toBe(TINY_PNG_DATA_URL);
      const drawnOut = createdCanvases[createdCanvases.length - 1]!;
      expect(drawnOut.width).toBe(480);
      expect(drawnOut.height).toBe(216);
      expect(drawnOut.drawImageCalls).toBe(1);
      expect(drawnOut.fillTexts).toEqual(['Kế toán trưởng - Phòng Tài chính']);

      const typedUrl = typedTextWithCaptionToPngDataUrl(
        'Nguyễn Văn A',
        'Kế toán trưởng - Phòng Tài chính',
      );
      expect(typedUrl).toBe(TINY_PNG_DATA_URL);
      const typedOut = createdCanvases[createdCanvases.length - 1]!;
      expect(typedOut.width).toBe(480);
      expect(typedOut.height).toBe(216);
      expect(typedOut.fillTexts).toEqual(['Nguyễn Văn A', 'Kế toán trưởng - Phòng Tài chính']);

      encodeCalls = 0;
      vi.stubGlobal('document', {
        createElement: () => makeMockCanvas(false),
      });
      const oversizedInitialCanvas = {
        width: 480,
        height: 216,
        toDataURL: () => `data:image/png;base64,${'A'.repeat(400_000)}`,
      } as unknown as HTMLCanvasElement;
      const downscaled = encodeCanvasWithinSignatureCap(oversizedInitialCanvas, SIGN_SIGNATURE_PNG_MAX_BYTES);
      expect(downscaled).toBe(TINY_PNG_DATA_URL);
      const scaledOut = createdCanvases[createdCanvases.length - 1]!;
      expect(scaledOut.width).toBe(Math.round(480 * 0.8));
      expect(scaledOut.height).toBe(Math.round(216 * 0.8));
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('SignaturePadModal & SignSettings caption composer SSR (#12486)', () => {
  it('renders optional Title / Department caption input and live preview in SignaturePadModal for signature mode', () => {
    const html = renderLocale(
      createElement(SignaturePadModal, {
        open: true,
        mode: 'signature',
        defaultName: 'Nguyễn Văn A',
        defaultCaption: 'Kế toán trưởng - Phòng Tài chính',
        onOpenChange: vi.fn(),
        onConfirm: vi.fn(),
      }),
      'vi',
    );

    expect(html).toContain('data-testid="signature-caption-composer"');
    expect(html).toContain('data-testid="signature-caption-input"');
    expect(html).toContain('data-testid="signature-caption-counter"');
    expect(html).toContain('data-testid="signature-caption-live-preview"');
    expect(html).toContain('Kế toán trưởng - Phòng Tài chính');
    expect(html).toContain('maxlength="80"');
    expect(html).toContain('min-h-11');
  });

  it('omits Title / Department caption composer in initials mode', () => {
    const html = renderLocale(
      createElement(SignaturePadModal, {
        open: true,
        mode: 'initials',
        defaultCaption: 'Kế toán trưởng',
        onOpenChange: vi.fn(),
        onConfirm: vi.fn(),
      }),
      'vi',
    );

    expect(html).toContain('data-testid="signature-draw-canvas"');
    expect(html).not.toContain('data-testid="signature-caption-composer"');
    expect(html).not.toContain('data-testid="signature-caption-live-preview"');
  });

  it('renders caption input section inside SignMemberSignaturesAndStampsSection', () => {
    const html = renderLocale(
      createElement(SignMemberSignaturesAndStampsSection, { slug: 'acme' }),
      'en',
    );

    expect(html).toContain('data-testid="member-signature-caption-settings"');
    expect(html).toContain('data-testid="member-signature-caption-input"');
    expect(html).toContain('Signature title / department caption (optional)');
    expect(html).toContain('min-h-11');
  });

  it('maintains VI/EN i18n key parity and zero em or en dashes in caption copy', () => {
    const viMsg = catalog('vi') as {
      sign: { ceremony: Record<string, string>; settings: Record<string, string> };
    };
    const enMsg = catalog('en') as {
      sign: { ceremony: Record<string, string>; settings: Record<string, string> };
    };

    const ceremonyKeys = ['captionLabel', 'captionPlaceholder', 'captionHint'] as const;
    for (const key of ceremonyKeys) {
      expect(typeof viMsg.sign.ceremony[key]).toBe('string');
      expect(typeof enMsg.sign.ceremony[key]).toBe('string');
      expect(viMsg.sign.ceremony[key]!.length).toBeGreaterThan(0);
      expect(enMsg.sign.ceremony[key]!.length).toBeGreaterThan(0);
      expect(viMsg.sign.ceremony[key]).not.toMatch(/[\u2013\u2014]/);
      expect(enMsg.sign.ceremony[key]).not.toMatch(/[\u2013\u2014]/);
    }

    const settingsKeys = [
      'signatureCaptionLabel',
      'signatureCaptionPlaceholder',
      'signatureCaptionHint',
      'signatureCaptionPreviewLabel',
    ] as const;
    for (const key of settingsKeys) {
      expect(typeof viMsg.sign.settings[key]).toBe('string');
      expect(typeof enMsg.sign.settings[key]).toBe('string');
      expect(viMsg.sign.settings[key]!.length).toBeGreaterThan(0);
      expect(enMsg.sign.settings[key]!.length).toBeGreaterThan(0);
      expect(viMsg.sign.settings[key]).not.toMatch(/[\u2013\u2014]/);
      expect(enMsg.sign.settings[key]).not.toMatch(/[\u2013\u2014]/);
    }
  });
});
