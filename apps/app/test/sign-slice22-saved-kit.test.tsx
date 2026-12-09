// SPDX-License-Identifier: AGPL-3.0-only
// Unit & component tests for eSign Slice 22 (#7784):
//   - Client-side photo white-background cleanup, bounding-box auto-trim, and metrics
//   - 1-tap Saved Kit countersign planner & strict in-person / cross-org isolation
//   - SignCeremonyReadyView Saved Kit bar rendering in VI and EN
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import { catalog } from '../src/i18n/runtime.ts';
import type { PublicSignField, SignMemberSignatureItem, SignOrgStampItem } from '../src/lib/sign-api.ts';
import {
  cleanSignatureOrStampRgba,
  computeScaledTargetDimensions,
  computeSignatureImageMetrics,
  isSupportedSignaturePhotoFile,
} from '../src/lib/sign-signature.ts';
import { SignCeremonyReadyView, planSavedKitFill } from '../src/routes/sign-ceremony.tsx';

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const { createElement } = await import('react');
  return {
    ...(await importOriginal<object>()),
    Link: ({ children, to }: { children?: ReactNode; to: string }) => createElement('a', { href: to }, children),
    useParams: () => ({ slug: 'acme' }),
    useNavigate: () => vi.fn(),
  };
});

vi.mock('../src/components/sign/pdf-canvas-viewer.tsx', async () => {
  const { createElement } = await import('react');
  return {
    PdfCanvasViewer: ({ renderOverlay, pageNumber }: { renderOverlay?: (page: number) => ReactNode; pageNumber: number }) =>
      createElement('div', { 'data-testid': 'mock-pdf-viewer' }, renderOverlay ? renderOverlay(pageNumber) : null),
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
    clientForOrg: vi.fn(),
    orglessClient: { me: { get: vi.fn() } },
    getCurrentOrg: () => 'acme',
    uploadFiles: vi.fn(),
    fetchFile: vi.fn(),
    errorMessage: (e: unknown) => String(e),
    isStepUpRequired: () => false,
  };
});

const TINY_PNG =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

function makeTestRgba(
  width: number,
  height: number,
  paint: (x: number, y: number) => [number, number, number, number],
): Uint8ClampedArray {
  const buf = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const [r, g, b, a] = paint(x, y);
      const idx = (y * width + x) * 4;
      buf[idx] = r;
      buf[idx + 1] = g;
      buf[idx + 2] = b;
      buf[idx + 3] = a;
    }
  }
  return buf;
}

function renderWithIntl(node: ReactNode, locale: 'vi' | 'en' = 'vi'): string {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return renderToStaticMarkup(
    <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
      <QueryClientProvider client={qc}>{node}</QueryClientProvider>
    </IntlProvider>,
  );
}

const SAMPLE_SAVED_SIGNATURES: SignMemberSignatureItem[] = [
  {
    id: '01900000-0000-7000-8000-000000000201',
    kind: 'signature',
    signatureKind: 'draw',
    signatureTypedText: null,
    signaturePngBase64: TINY_PNG,
    imageSha256: 'a'.repeat(64),
    widthPx: 320,
    heightPx: 120,
    createdAt: '2026-12-09T00:00:00.000Z',
    updatedAt: '2026-12-09T00:00:00.000Z',
  },
  {
    id: '01900000-0000-7000-8000-000000000202',
    kind: 'initials',
    signatureKind: 'draw',
    signatureTypedText: null,
    signaturePngBase64: TINY_PNG,
    imageSha256: 'b'.repeat(64),
    widthPx: 180,
    heightPx: 90,
    createdAt: '2026-12-09T00:00:00.000Z',
    updatedAt: '2026-12-09T00:00:00.000Z',
  },
];

const SAMPLE_STAMPS: SignOrgStampItem[] = [
  {
    id: '01900000-0000-7000-8000-000000000301',
    name: 'Con dau cong ty',
    stampKind: 'company',
    status: 'active',
    fileId: null,
    stampPngBase64: TINY_PNG,
    imageSha256: 'c'.repeat(64),
    widthPx: 360,
    heightPx: 220,
    createdBy: '01900000-0000-7000-8000-000000000099',
    archivedAt: null,
    createdAt: '2026-12-09T00:00:00.000Z',
    updatedAt: '2026-12-09T00:00:00.000Z',
  },
];

const SAMPLE_FIELDS: PublicSignField[] = [
  {
    id: '01900000-0000-7000-8000-000000000401',
    fieldType: 'signature',
    pageNumber: 1,
    xNorm: 0.1,
    yNorm: 0.7,
    wNorm: 0.25,
    hNorm: 0.1,
    label: 'Chu ky',
    required: true,
    fontSizePt: null,
  },
  {
    id: '01900000-0000-7000-8000-000000000402',
    fieldType: 'initials',
    pageNumber: 1,
    xNorm: 0.4,
    yNorm: 0.7,
    wNorm: 0.15,
    hNorm: 0.08,
    label: 'Ky nhay',
    required: true,
    fontSizePt: null,
  },
  {
    id: '01900000-0000-7000-8000-000000000403',
    fieldType: 'stamp',
    pageNumber: 1,
    xNorm: 0.6,
    yNorm: 0.7,
    wNorm: 0.2,
    hNorm: 0.12,
    label: 'Con dau',
    required: true,
    fontSizePt: null,
  },
];

describe('Slice 22 photo background cleanup & metrics (#7784)', () => {
  it('validates supported JPG/PNG photo uploads and rejects SVG or empty files', () => {
    expect(isSupportedSignaturePhotoFile({ type: 'image/jpeg', name: 'sig.jpg', size: 1024 })).toBe(true);
    expect(isSupportedSignaturePhotoFile({ type: 'image/png', name: 'stamp.png', size: 2048 })).toBe(true);
    expect(isSupportedSignaturePhotoFile({ type: 'image/svg+xml', name: 'evil.svg', size: 512 })).toBe(false);
    expect(isSupportedSignaturePhotoFile({ type: 'image/png', name: 'empty.png', size: 0 })).toBe(false);
  });

  it('strips white paper background to transparent alpha and trims bounding box around dark ink', () => {
    const rgba = makeTestRgba(40, 20, (x, y) => {
      const isInk = x >= 10 && x <= 29 && y >= 6 && y <= 13;
      return isInk ? [25, 30, 40, 255] : [250, 249, 247, 255];
    });

    const cleaned = cleanSignatureOrStampRgba(rgba, 40, 20, { mode: 'signature', removeBackground: true });
    expect(cleaned.cropBox).toEqual({ x: 10, y: 6, width: 20, height: 8 });
    expect(cleaned.clippedEdges).toBe(false);

    const metrics = computeSignatureImageMetrics(cleaned.rgba, 40, 20, 14_000, cleaned.clippedEdges);
    expect(metrics.transparentRatio).toBeGreaterThan(0.75);
    expect(metrics.inkCoverageRatio).toBeGreaterThan(0.15);
    expect(metrics.averageInkContrast).toBeGreaterThan(0.8);
  });

  it('preserves red company stamp ink and reports high redInkRatio', () => {
    const rgba = makeTestRgba(30, 30, (x, y) => {
      const isRedSeal = x >= 8 && x <= 21 && y >= 8 && y <= 21;
      return isRedSeal ? [205, 32, 38, 255] : [248, 248, 248, 255];
    });

    const cleaned = cleanSignatureOrStampRgba(rgba, 30, 30, { mode: 'stamp', removeBackground: true });
    expect(cleaned.cropBox).toEqual({ x: 8, y: 8, width: 14, height: 14 });
    const metrics = computeSignatureImageMetrics(cleaned.rgba, 30, 30, 22_000, cleaned.clippedEdges);
    expect(metrics.redInkRatio).toBeGreaterThan(0.95);
    expect(metrics.transparentRatio).toBeGreaterThan(0.7);
  });

  it('scales cropped dimensions cleanly within 2000x1000 bounds', () => {
    const scaled = computeScaledTargetDimensions(3000, 1500, { maxWidth: 960, maxHeight: 480 });
    expect(scaled.width).toBeLessThanOrEqual(960);
    expect(scaled.height).toBeLessThanOrEqual(480);
    expect(scaled.padX).toBeGreaterThanOrEqual(4);
    expect(scaled.padY).toBeGreaterThanOrEqual(4);
  });
});

describe('Slice 22 1-tap Saved Kit countersign isolation & UI (#7784)', () => {
  it('plans 1-tap fill for all unfilled signature, initials, and stamp fields for matched org member', () => {
    const plan = planSavedKitFill({
      isInPerson: false,
      hasWorkspaceOrgMatch: true,
      fields: SAMPLE_FIELDS,
      answers: {},
      savedSignatures: SAMPLE_SAVED_SIGNATURES,
      selectedStamp: SAMPLE_STAMPS[0]!,
    });
    expect(plan.map((p) => p.fieldType)).toEqual(['signature', 'initials', 'stamp']);

    // Skips already-filled fields.
    const partial = planSavedKitFill({
      isInPerson: false,
      hasWorkspaceOrgMatch: true,
      fields: SAMPLE_FIELDS,
      answers: {
        [SAMPLE_FIELDS[0]!.id]: { signaturePngDataUrl: `data:image/png;base64,${TINY_PNG}` },
      },
      savedSignatures: SAMPLE_SAVED_SIGNATURES,
      selectedStamp: SAMPLE_STAMPS[0]!,
    });
    expect(partial.map((p) => p.fieldType)).toEqual(['initials', 'stamp']);
  });

  it('strictly disables 1-tap Saved Kit on in-person ceremonies, cross-org sessions, and approver mode', () => {
    expect(
      planSavedKitFill({
        isInPerson: true,
        hasWorkspaceOrgMatch: true,
        fields: SAMPLE_FIELDS,
        answers: {},
        savedSignatures: SAMPLE_SAVED_SIGNATURES,
        selectedStamp: SAMPLE_STAMPS[0]!,
      }),
    ).toEqual([]);

    expect(
      planSavedKitFill({
        isInPerson: false,
        hasWorkspaceOrgMatch: false,
        fields: SAMPLE_FIELDS,
        answers: {},
        savedSignatures: SAMPLE_SAVED_SIGNATURES,
        selectedStamp: SAMPLE_STAMPS[0]!,
      }),
    ).toEqual([]);

    expect(
      planSavedKitFill({
        isInPerson: false,
        hasWorkspaceOrgMatch: true,
        isApproverCeremony: true,
        fields: SAMPLE_FIELDS,
        answers: {},
        savedSignatures: SAMPLE_SAVED_SIGNATURES,
        selectedStamp: SAMPLE_STAMPS[0]!,
      }),
    ).toEqual([]);
  });

  it('renders 1-tap Saved Kit bar in VI and EN only when authenticated & not in-person', () => {
    const baseViewState = {
      state: 'ready' as const,
      orgName: 'Cong ty ABC',
      title: 'Hop dong dich vu',
      message: null,
      signerName: 'Nguyen Van An',
      roleLabel: 'Giam doc',
      signerRole: 'signer' as const,
      pageCount: 1,
      fields: SAMPLE_FIELDS,
      expiresAt: '2027-06-01T00:00:00Z',
      inPerson: false,
      branding: null,
    };
    const commonProps = {
      viewState: baseViewState,
      answers: {},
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
      savedSignatures: SAMPLE_SAVED_SIGNATURES,
      savedStamps: SAMPLE_STAMPS,
    };

    const htmlVi = renderWithIntl(<SignCeremonyReadyView {...commonProps} canSaveSignatureProfile />, 'vi');
    expect(htmlVi).toContain('data-testid="ceremony-saved-kit-bar"');
    expect(htmlVi).toContain('data-testid="ceremony-apply-saved-kit-btn"');
    expect(htmlVi).toContain('Áp dụng bộ chữ ký &amp; dấu (1 chạm)');

    const htmlEn = renderWithIntl(<SignCeremonyReadyView {...commonProps} canSaveSignatureProfile />, 'en');
    expect(htmlEn).toContain('data-testid="ceremony-saved-kit-bar"');
    expect(htmlEn).toContain('Apply saved kit (1 tap)');

    const htmlInPerson = renderWithIntl(
      <SignCeremonyReadyView {...commonProps} inPerson canSaveSignatureProfile />,
      'vi',
    );
    expect(htmlInPerson).not.toContain('data-testid="ceremony-saved-kit-bar"');

    const htmlCrossOrg = renderWithIntl(
      <SignCeremonyReadyView {...commonProps} canSaveSignatureProfile={false} />,
      'vi',
    );
    expect(htmlCrossOrg).not.toContain('data-testid="ceremony-saved-kit-bar"');
  });
});
