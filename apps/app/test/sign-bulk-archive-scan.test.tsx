// SPDX-License-Identifier: AGPL-3.0-only
// Unit & SSR tests for Wave 52C (#12962): multi-photo (.jpg/.png/.webp) A4 PDF bundling,
// <=3-page red-stamp scanned PDF Vision fallback, and 100% AI-off deterministic thumbnail preview.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { catalog } from '../src/i18n/runtime.ts';
import {
  SIGN_PHOTO_MAX_FILES,
  SIGN_PHOTO_MAX_FILE_BYTES,
  SignPhotoBundleError,
  buildA4PdfFromJpegPages,
  bundlePhotosToA4PdfFile,
  computeA4FittedRect,
  detectPhotoMimeFromMagicBytes,
  hasNonDefaultExifOrientation,
  parseJpegDimensions,
} from '../src/lib/sign-photo-pdf.ts';
import {
  selectScanThumbnailPageNumbers,
  selectScanVisionPageNumbers,
} from '../src/lib/sign-pdf.ts';
import {
  isSparseScannedPdfPages,
  partitionBulkArchiveIncomingFiles,
  runBulkObligationExtraction,
  saveManualScanObligation,
  type BulkArchiveQueueItem,
} from '../src/lib/sign-bulk-archive.ts';

const aiState = vi.hoisted(() => ({
  status: 'ready' as 'ready' | 'off' | 'budgetStop',
}));

vi.mock('@ludy/ui/components/dialog', async () => {
  const { createElement } = await import('react');
  const wrap =
    (tag: string) =>
    ({ children, className, ...rest }: { children?: ReactNode | undefined; className?: string } & Record<string, unknown>) =>
      createElement(
        tag,
        {
          ...(className ? { className } : {}),
          ...(typeof rest['data-testid'] === 'string' ? { 'data-testid': rest['data-testid'] } : {}),
        },
        children,
      );
  return {
    Dialog: ({ open = true, children }: { open?: boolean; children?: ReactNode }) =>
      open ? createElement('div', { 'data-slot': 'dialog' }, children) : null,
    DialogClose: wrap('button'),
    DialogContent: wrap('div'),
    DialogDescription: wrap('p'),
    DialogFooter: wrap('div'),
    DialogHeader: wrap('div'),
    DialogTitle: wrap('h2'),
  };
});

vi.mock('../src/lib/ai-availability.ts', () => ({
  useAiAvailability: () => ({
    status: aiState.status,
    resetAt: null,
    percent: null,
  }),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  return {
    queryClient: new QC({ defaultOptions: { queries: { retry: false } } }),
    errorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
    getCurrentOrg: () => 'acme',
  };
});

vi.mock('../src/lib/sign-api.ts', () => ({
  uploadSignPdf: vi.fn(),
  downloadSignPdfBytes: vi.fn(),
  importSignFromGoogleDrive: vi.fn(),
  signApi: {
    archiveExternalEnvelope: vi.fn(),
    getEnvelope: vi.fn(),
    extractObligations: vi.fn(),
    upsertObligation: vi.fn(),
    suggestFolder: vi.fn(),
    setEnvelopeFolder: vi.fn(),
    createFolder: vi.fn(),
  },
}));

vi.mock('../src/lib/sign-pdf.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/sign-pdf.ts')>();
  return {
    ...actual,
    extractPdfPagesText: vi.fn(),
    rasterizePdfScanPages: vi.fn(),
  };
});

const { BulkArchiveExternalDialog } = await import('../src/components/sign/bulk-archive-external-dialog.tsx');

// Minimal valid JPEG with SOF0 segment declaring dimensions and component count (default 3 = RGB).
function makeMinimalJpegBytes(width = 640, height = 480, components = 3): Uint8Array {
  const sofLen = 8 + components * 3;
  const compBytes: number[] = [];
  for (let c = 1; c <= components; c += 1) {
    compBytes.push(c, 0x11, 0x00);
  }
  return new Uint8Array([
    0xff, 0xd8, // SOI
    0xff, 0xc0, // SOF0
    (sofLen >> 8) & 0xff, sofLen & 0xff,
    0x08, // precision
    (height >> 8) & 0xff, height & 0xff,
    (width >> 8) & 0xff, width & 0xff,
    components,
    ...compBytes,
    0xff, 0xd9, // EOI
  ]);
}

function makeRotatedExifJpegBytes(): Uint8Array {
  // SOI + APP1 Exif (big-endian TIFF, 1 IFD entry: tag 0x0112 Orientation = 6) + EOI
  return new Uint8Array([
    0xff, 0xd8,
    0xff, 0xe1, 0x00, 0x20,
    0x45, 0x78, 0x69, 0x66, 0x00, 0x00, // "Exif\0\0"
    0x4d, 0x4d, 0x00, 0x2a, 0x00, 0x00, 0x00, 0x08, // MM TIFF header, IFD0 at 8
    0x00, 0x01, // 1 entry
    0x01, 0x12, 0x00, 0x03, 0x00, 0x00, 0x00, 0x01, 0x00, 0x06, 0x00, 0x00, // Orientation = 6
    0xff, 0xd9,
  ]);
}

function makeMinimalPngBytes(): Uint8Array {
  return new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
}

function makeMinimalWebpBytes(): Uint8Array {
  return new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x10, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50]);
}

function makePdfFile(name: string, sizeBytes = 2048): File {
  const file = new File(['%PDF-1.4\n'], name, { type: 'application/pdf' });
  Object.defineProperty(file, 'size', { value: sizeBytes });
  return file;
}

function renderWithLocale(locale: 'vi' | 'en', node: ReactNode): string {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
        {node}
      </IntlProvider>
    </QueryClientProvider>,
  );
}

describe('sign-photo-pdf magic-byte validation and A4 PDF bundler (#12962)', () => {
  it('detects JPEG, PNG, and WebP magic bytes and rejects spoofed files', () => {
    expect(detectPhotoMimeFromMagicBytes(makeMinimalJpegBytes())).toBe('image/jpeg');
    expect(detectPhotoMimeFromMagicBytes(makeMinimalPngBytes())).toBe('image/png');
    expect(detectPhotoMimeFromMagicBytes(makeMinimalWebpBytes())).toBe('image/webp');
    expect(detectPhotoMimeFromMagicBytes(new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d]))).toBeNull();
    expect(detectPhotoMimeFromMagicBytes(new TextEncoder().encode('<svg onload=alert(1)>'))).toBeNull();
  });

  it('parses JPEG SOF0 dimensions + component count, detects rotated EXIF, and fits aspect ratio onto A4', () => {
    const dims = parseJpegDimensions(makeMinimalJpegBytes(1200, 1600, 3));
    expect(dims).toEqual({ width: 1200, height: 1600, components: 3 });
    expect(parseJpegDimensions(makeMinimalJpegBytes(800, 600, 1))?.components).toBe(1);
    expect(hasNonDefaultExifOrientation(makeMinimalJpegBytes(800, 600, 3))).toBe(false);
    expect(hasNonDefaultExifOrientation(makeRotatedExifJpegBytes())).toBe(true);
    const rect = computeA4FittedRect(1200, 1600);
    expect(rect.drawWidthPt).toBeGreaterThan(0);
    expect(rect.drawHeightPt).toBeGreaterThan(0);
    expect(rect.drawWidthPt).toBeLessThanOrEqual(595.28 - 48);
    expect(rect.drawHeightPt).toBeLessThanOrEqual(841.89 - 48);
  });

  it('bundles .jpg, .png, and .webp photos into a valid multi-page A4 PDF', async () => {
    const jpg = new File([makeMinimalJpegBytes(800, 1000) as BlobPart], 'hop-dong-1.jpg', { type: 'image/jpeg' });
    const png = new File([makeMinimalPngBytes() as BlobPart], 'hop-dong-2.png', { type: 'image/png' });
    const webp = new File([makeMinimalWebpBytes() as BlobPart], 'hop-dong-3.webp', { type: 'image/webp' });

    const bundled = await bundlePhotosToA4PdfFile([jpg, png, webp], {
      encodePhotoToJpeg: async () => ({
        jpegBytes: makeMinimalJpegBytes(800, 1000),
        widthPx: 800,
        heightPx: 1000,
      }),
    });

    expect(bundled.pageCount).toBe(3);
    expect(bundled.sourcePhotoCount).toBe(3);
    expect(bundled.file.type).toBe('application/pdf');
    expect(bundled.file.name).toBe('hop-dong-1-3p.pdf');

    const pdfText = new TextDecoder('latin1').decode(new Uint8Array(await bundled.file.arrayBuffer()));
    expect(pdfText.startsWith('%PDF-1.4\n')).toBe(true);
    expect(pdfText).toContain('/Type /Pages /Count 3');
    expect(pdfText).toContain('/MediaBox [0 0 595.28 841.89]');
    expect(pdfText).toContain('/Filter /DCTDecode');
    expect(pdfText).toContain('%%EOF');
  });

  it('rejects spoofed photo magic bytes, oversized photo, and >20 photo batches', async () => {
    const spoofed = new File([new TextEncoder().encode('not-an-image') as BlobPart], 'fake.jpg', { type: 'image/jpeg' });
    await expect(bundlePhotosToA4PdfFile([spoofed])).rejects.toMatchObject({
      name: 'SignPhotoBundleError',
      code: 'INVALID_MAGIC_BYTES',
    } satisfies Partial<SignPhotoBundleError>);

    const oversized = new File([makeMinimalJpegBytes() as BlobPart], 'huge.jpg', { type: 'image/jpeg' });
    Object.defineProperty(oversized, 'size', { value: SIGN_PHOTO_MAX_FILE_BYTES + 1 });
    await expect(bundlePhotosToA4PdfFile([oversized])).rejects.toMatchObject({
      code: 'FILE_TOO_LARGE',
    });

    const tooMany = Array.from({ length: SIGN_PHOTO_MAX_FILES + 1 }, (_, i) =>
      new File([makeMinimalJpegBytes() as BlobPart], `p-${i + 1}.jpg`, { type: 'image/jpeg' }),
    );
    await expect(bundlePhotosToA4PdfFile(tooMany)).rejects.toMatchObject({
      code: 'TOO_MANY_PHOTOS',
    });
  });

  it('builds a valid xref table for single and multi-page A4 PDFs', () => {
    const bytes = buildA4PdfFromJpegPages([
      { jpegBytes: makeMinimalJpegBytes(600, 800), widthPx: 600, heightPx: 800 },
      { jpegBytes: makeMinimalJpegBytes(600, 800), widthPx: 600, heightPx: 800 },
    ]);
    const text = new TextDecoder('latin1').decode(bytes);
    expect(text).toContain('xref\n0 9\n');
    expect(text).toContain('trailer\n<< /Size 9 /Root 1 0 R >>');
  });
});

describe('scan page selection and Vision / AI-off fallback orchestration (#12962)', () => {
  it('selects at most 3 pages (Page 1 + Last 2) for Vision and Page 1 + Last for thumbnails', () => {
    expect(selectScanVisionPageNumbers(0)).toEqual([]);
    expect(selectScanVisionPageNumbers(1)).toEqual([1]);
    expect(selectScanVisionPageNumbers(2)).toEqual([1, 2]);
    expect(selectScanVisionPageNumbers(3)).toEqual([1, 2, 3]);
    expect(selectScanVisionPageNumbers(8)).toEqual([1, 7, 8]);

    expect(selectScanThumbnailPageNumbers(1)).toEqual([1]);
    expect(selectScanThumbnailPageNumbers(8)).toEqual([1, 8]);
  });

  it('partitions incoming PDFs vs camera photos cleanly', () => {
    const files = [
      makePdfFile('contract.pdf'),
      new File([makeMinimalJpegBytes() as BlobPart], 'page1.jpg', { type: 'image/jpeg' }),
      new File([makeMinimalPngBytes() as BlobPart], 'page2.png', { type: 'image/png' }),
      new File([makeMinimalWebpBytes() as BlobPart], 'page3.webp', { type: 'image/webp' }),
    ];
    const { pdfAndOtherFiles, photoFiles } = partitionBulkArchiveIncomingFiles(files);
    expect(pdfAndOtherFiles.map((f) => f.name)).toEqual(['contract.pdf']);
    expect(photoFiles.map((f) => f.name)).toEqual(['page1.jpg', 'page2.png', 'page3.webp']);
  });

  it('triggers bounded <=3-page Vision extraction when extracted PDF text is < 80 chars and AI is enabled', async () => {
    const scannedItem: BulkArchiveQueueItem = {
      id: 'scan-1',
      file: makePdfFile('red-stamp-scan.pdf'),
      fileName: 'red-stamp-scan.pdf',
      sizeBytes: 4096,
      title: 'Hop dong dau do 2026',
      signedDate: '2026-06-01',
      status: 'archived',
      errorMessage: null,
      envelopeId: 'env-scan-1',
      inspectStatus: 'passed',
      extractStatus: 'idle',
      extractCount: 0,
      extractedExpiryDate: null,
      extractNote: null,
    };

    let state: BulkArchiveQueueItem[] = [scannedItem];
    const rasterizeScanPages = vi.fn(async () => ({
      pageCount: 6,
      visionPages: [
        { page: 1, mediaType: 'image/png' as const, dataBase64: 'iVBORw0KGgoAAAANSUhEUg==', widthPx: 900, heightPx: 1200 },
        { page: 5, mediaType: 'image/png' as const, dataBase64: 'iVBORw0KGgoAAAANSUhEUg==', widthPx: 900, heightPx: 1200 },
        { page: 6, mediaType: 'image/png' as const, dataBase64: 'iVBORw0KGgoAAAANSUhEUg==', widthPx: 900, heightPx: 1200 },
      ],
      thumbnails: [
        { page: 1, dataUrl: 'data:image/png;base64,AAA' },
        { page: 6, dataUrl: 'data:image/png;base64,BBB' },
      ],
    }));

    const extractObligations = vi.fn(async () => ({
      ai: 'used',
      status: 'proposed',
      obligation: {
        expiryDate: '2027-06-01',
        obligations: [{ title: 'Thanh toan dot 1' }],
        proposal: {
          expiryDate: '2027-06-01',
          obligations: [{ title: 'Thanh toan dot 1' }],
        },
      },
    }));

    const summary = await runBulkObligationExtraction({
      items: state,
      aiAvailable: true,
      getEnvelope: async () => ({ inspectStatus: 'passed' }),
      extractPdfText: async () => [{ page: 1, text: 'Scan only' }], // < 80 chars
      rasterizeScanPages,
      extractObligations,
      formatError: (err) => String(err),
      onUpdate: (id, patch) => {
        state = state.map((entry) => (entry.id === id ? { ...entry, ...patch } : entry));
      },
    });

    expect(summary).toEqual({
      extractedFiles: 1,
      totalObligations: 1,
      failedFiles: 0,
      scanManualFiles: 0,
      blockedReason: null,
    });
    expect(rasterizeScanPages).toHaveBeenCalledWith(scannedItem.file, { thumbnailOnly: false });
    expect(extractObligations).toHaveBeenCalledWith(
      'env-scan-1',
      [{ page: 1, text: 'Scan only' }],
      expect.arrayContaining([
        expect.objectContaining({ page: 1, mediaType: 'image/png' }),
        expect.objectContaining({ page: 5, mediaType: 'image/png' }),
        expect.objectContaining({ page: 6, mediaType: 'image/png' }),
      ]),
    );
    expect(state[0]?.extractStatus).toBe('extracted');
    expect(state[0]?.visionFallbackUsed).toBe(true);
    expect(state[0]?.scanThumbnails).toHaveLength(2);
  });

  it('skips Vision call cleanly when AI is off and attaches Page 1 + Last Page thumbnails for manual entry', async () => {
    const scannedItem: BulkArchiveQueueItem = {
      id: 'scan-off',
      file: makePdfFile('scan-ai-off.pdf'),
      fileName: 'scan-ai-off.pdf',
      sizeBytes: 2048,
      title: 'Hop dong scan AI tat',
      signedDate: '2026-06-01',
      status: 'archived',
      errorMessage: null,
      envelopeId: 'env-scan-off',
      inspectStatus: 'passed',
      extractStatus: 'idle',
      extractCount: 0,
      extractedExpiryDate: null,
      extractNote: null,
    };

    let state: BulkArchiveQueueItem[] = [scannedItem];
    const rasterizeScanPages = vi.fn(async () => ({
      pageCount: 5,
      visionPages: [],
      thumbnails: [
        { page: 1, dataUrl: 'data:image/png;base64,PAGE1' },
        { page: 5, dataUrl: 'data:image/png;base64,PAGE5' },
      ],
    }));
    const extractObligations = vi.fn();

    const summary = await runBulkObligationExtraction({
      items: state,
      aiAvailable: false,
      getEnvelope: async () => ({ inspectStatus: 'passed' }),
      extractPdfText: async () => [],
      rasterizeScanPages,
      extractObligations,
      formatError: (err) => String(err),
      onUpdate: (id, patch) => {
        state = state.map((entry) => (entry.id === id ? { ...entry, ...patch } : entry));
      },
    });

    expect(extractObligations).not.toHaveBeenCalled();
    expect(rasterizeScanPages).toHaveBeenCalledWith(scannedItem.file, { thumbnailOnly: true });
    expect(summary).toEqual({
      extractedFiles: 0,
      totalObligations: 0,
      failedFiles: 0,
      scanManualFiles: 1,
      blockedReason: null,
    });
    expect(state[0]?.extractStatus).toBe('scan_manual');
    expect(state[0]?.isImageOnlyScan).toBe(true);
    expect(state[0]?.scanThumbnails).toEqual([
      { page: 1, dataUrl: 'data:image/png;base64,PAGE1' },
      { page: 5, dataUrl: 'data:image/png;base64,PAGE5' },
    ]);
  });

  it('handles mixed text-PDF + scanned-PDF batches cleanly when AI is off without calling the server', async () => {
    const textItem: BulkArchiveQueueItem = {
      id: 'mix-text',
      file: makePdfFile('digital-contract.pdf'),
      fileName: 'digital-contract.pdf',
      sizeBytes: 2048,
      title: 'Digital Contract',
      signedDate: '2026-06-01',
      status: 'archived',
      errorMessage: null,
      envelopeId: 'env-mix-text',
      inspectStatus: 'passed',
      extractStatus: 'idle',
      extractCount: 0,
      extractedExpiryDate: null,
      extractNote: null,
    };
    const scanItem: BulkArchiveQueueItem = {
      id: 'mix-scan',
      file: makePdfFile('scanned-contract.pdf'),
      fileName: 'scanned-contract.pdf',
      sizeBytes: 2048,
      title: 'Scanned Contract',
      signedDate: '2026-06-01',
      status: 'archived',
      errorMessage: null,
      envelopeId: 'env-mix-scan',
      inspectStatus: 'passed',
      extractStatus: 'idle',
      extractCount: 0,
      extractedExpiryDate: null,
      extractNote: null,
    };

    let state: BulkArchiveQueueItem[] = [textItem, scanItem];
    const extractObligations = vi.fn();
    const rasterizeScanPages = vi.fn(async () => ({
      pageCount: 4,
      visionPages: [],
      thumbnails: [
        { page: 1, dataUrl: 'data:image/jpeg;base64,T1' },
        { page: 4, dataUrl: 'data:image/jpeg;base64,T4' },
      ],
    }));

    const summary = await runBulkObligationExtraction({
      items: state,
      aiAvailable: false,
      getEnvelope: async () => ({ inspectStatus: 'passed' }),
      extractPdfText: async (file) =>
        file.name === 'digital-contract.pdf'
          ? [{ page: 1, text: 'A'.repeat(120) }]
          : [{ page: 1, text: 'Page 1' }],
      rasterizeScanPages,
      extractObligations,
      formatError: (err) => String(err),
      onUpdate: (id, patch) => {
        state = state.map((entry) => (entry.id === id ? { ...entry, ...patch } : entry));
      },
    });

    expect(extractObligations).not.toHaveBeenCalled();
    expect(rasterizeScanPages).toHaveBeenCalledTimes(1);
    expect(summary.scanManualFiles).toBe(1);
    expect(state[0]?.extractStatus).toBe('ai_blocked');
    expect(state[1]?.extractStatus).toBe('scan_manual');
    expect(state[1]?.scanThumbnails).toHaveLength(2);
  });

  it('treats counterparty+value-only Vision proposals as extracted and detects multi-page repeated scanner watermarks', async () => {
    const repeatedWatermark = [
      { page: 1, text: 'Scanned with CamScanner' },
      { page: 2, text: 'Scanned with CamScanner' },
      { page: 3, text: 'Scanned with CamScanner' },
      { page: 4, text: 'Scanned with CamScanner' },
      { page: 5, text: 'Scanned with CamScanner' },
    ];
    expect(isSparseScannedPdfPages(repeatedWatermark)).toBe(true);

    const item: BulkArchiveQueueItem = {
      id: 'scan-val-only',
      file: makePdfFile('watermark-scan.pdf'),
      fileName: 'watermark-scan.pdf',
      sizeBytes: 4096,
      title: 'Watermark Scan',
      signedDate: '2026-06-01',
      status: 'archived',
      errorMessage: null,
      envelopeId: 'env-watermark',
      inspectStatus: 'passed',
      extractStatus: 'idle',
      extractCount: 0,
      extractedExpiryDate: null,
      extractNote: null,
    };

    let state: BulkArchiveQueueItem[] = [item];
    const rasterizeScanPages = vi.fn(async () => ({
      pageCount: 5,
      visionPages: [
        { page: 1, mediaType: 'image/jpeg' as const, dataBase64: '/9j/4AAQSkZJRgABAQ==', widthPx: 900, heightPx: 1200 },
      ],
      thumbnails: [{ page: 1, dataUrl: 'data:image/jpeg;base64,T1' }],
    }));

    const summary = await runBulkObligationExtraction({
      items: state,
      aiAvailable: true,
      getEnvelope: async () => ({ inspectStatus: 'passed' }),
      extractPdfText: async () => repeatedWatermark,
      rasterizeScanPages,
      extractObligations: async () => ({
        ai: 'used',
        status: 'proposed',
        obligation: {
          expiryDate: null,
          obligations: [],
          proposal: {
            counterpartyName: 'Cong ty TNHH An Binh',
            contractValue: '85000000',
            expiryDate: null,
            obligations: [],
          },
        },
      }),
      formatError: (err) => String(err),
      onUpdate: (id, patch) => {
        state = state.map((entry) => (entry.id === id ? { ...entry, ...patch } : entry));
      },
    });

    expect(rasterizeScanPages).toHaveBeenCalledTimes(1);
    expect(summary.extractedFiles).toBe(1);
    expect(summary.scanManualFiles).toBe(0);
    expect(state[0]?.extractStatus).toBe('extracted');
    expect(state[0]?.visionFallbackUsed).toBe(true);
  });

  it('saveManualScanObligation fails closed on read error, refuses pending AI proposals, and preserves confirmed terms', async () => {
    const upsertObligation = vi.fn(async () => ({}));

    // 1. Read error never calls upsertObligation
    await expect(
      saveManualScanObligation({
        envelopeId: 'env-err',
        counterpartyName: 'Ben B',
        expiryDate: '2027-01-01',
        getObligation: async () => {
          throw new Error('503 Service Unavailable');
        },
        upsertObligation,
      }),
    ).rejects.toThrow('503 Service Unavailable');
    expect(upsertObligation).not.toHaveBeenCalled();

    // 2. Pending AI proposal is never silently confirmed or overwritten
    const pendingOutcome = await saveManualScanObligation({
      envelopeId: 'env-pending',
      counterpartyName: 'Ben B',
      expiryDate: '2027-01-01',
      getObligation: async () => ({
        obligation: {
          status: 'proposed',
          counterpartyName: null,
          effectiveDate: null,
          expiryDate: null,
          renewalNoticeDays: null,
          autoRenew: false,
          contractValue: null,
          currency: 'VND',
          obligations: [],
          proposal: { counterpartyName: 'AI Proposed Co', contractValue: '99000000' },
        },
      }),
      upsertObligation,
    });
    expect(pendingOutcome).toEqual({ outcome: 'has_pending_proposal' });
    expect(upsertObligation).not.toHaveBeenCalled();

    // 3. Confirmed record preserves existing confirmed fields when adding manual counterparty/expiry
    const savedOutcome = await saveManualScanObligation({
      envelopeId: 'env-confirmed',
      counterpartyName: 'Updated Partner',
      expiryDate: null,
      getObligation: async () => ({
        obligation: {
          status: 'confirmed',
          counterpartyName: 'Old Partner',
          effectiveDate: '2026-01-01',
          expiryDate: '2027-01-01',
          renewalNoticeDays: 30,
          autoRenew: true,
          contractValue: '50000000',
          currency: 'VND',
          obligations: [
            {
              id: 'o1',
              title: 'Pay quarterly',
              dueDate: '2026-04-01',
              status: 'pending',
              pageNumber: 2,
              quoteExcerpt: 'Pay quarterly',
              proposedByAi: false,
            },
          ],
          proposal: null,
        },
      }),
      upsertObligation,
    });
    expect(savedOutcome).toEqual({ outcome: 'saved' });
    expect(upsertObligation).toHaveBeenCalledWith(
      expect.objectContaining({
        envelopeId: 'env-confirmed',
        counterpartyName: 'Updated Partner',
        effectiveDate: '2026-01-01',
        expiryDate: '2027-01-01',
        renewalNoticeDays: 30,
        autoRenew: true,
        contractValue: '50000000',
        obligations: [expect.objectContaining({ id: 'o1', title: 'Pay quarterly' })],
      }),
    );
  });

  it('attributes decode failure to the exact corrupt photo filename in bundlePhotosToA4PdfFile', async () => {
    const okPhoto = new File([makeMinimalJpegBytes() as BlobPart], 'page-1.jpg', { type: 'image/jpeg' });
    const badPhoto = new File([makeMinimalPngBytes() as BlobPart], 'page-2-corrupt.png', { type: 'image/png' });

    await expect(
      bundlePhotosToA4PdfFile([okPhoto, badPhoto], {
        encodePhotoToJpeg: async (_bytes, mime) => {
          if (mime === 'image/png') throw new Error('DOMException: decode failed');
          return { jpegBytes: makeMinimalJpegBytes(), widthPx: 640, heightPx: 480 };
        },
      }),
    ).rejects.toMatchObject({
      code: 'INVALID_MAGIC_BYTES',
      fileName: 'page-2-corrupt.png',
    });
  });
});

describe('BulkArchiveExternalDialog Wave 52C UI & AI-off deterministic fallback (#12962)', () => {
  beforeEach(() => {
    aiState.status = 'ready';
  });

  it('renders photo-accepting dropzone, photo bundle badge, and zero em/en dashes', () => {
    const bundledItem: BulkArchiveQueueItem = {
      id: 'photo-1',
      file: makePdfFile('hop-dong-3p.pdf', 12000),
      fileName: 'hop-dong-3p.pdf',
      sizeBytes: 12000,
      title: 'Hop dong chup anh',
      signedDate: '2026-07-01',
      status: 'queued',
      errorMessage: null,
      envelopeId: null,
      inspectStatus: null,
      extractStatus: 'idle',
      extractCount: 0,
      extractedExpiryDate: null,
      extractNote: null,
      bundledPhotoCount: 3,
      isImageOnlyScan: true,
    };

    const viHtml = renderWithLocale(
      'vi',
      <BulkArchiveExternalDialog orgSlug="acme" initialItems={[bundledItem]} onClose={() => {}} />,
    );

    expect(viHtml).toContain('.jpg,.jpeg,image/png,.png,image/webp,.webp');
    expect(viHtml).toContain('sign-bulk-archive-photo-bundle-badge');
    expect(viHtml).toContain('3 ảnh -&gt; PDF A4');
    expect(viHtml).toContain('min-h-11');
    expect(viHtml).toContain('[overflow-wrap:anywhere]');
    expect(viHtml).not.toContain('\u2014');
    expect(viHtml).not.toContain('\u2013');
  });

  it('renders deterministic AI-off scan badge and Page 1 + Last Page thumbnails beside manual entry', () => {
    aiState.status = 'off';
    const scanItem: BulkArchiveQueueItem = {
      id: 'scan-ui-1',
      file: makePdfFile('scan-dau-do.pdf', 8192),
      fileName: 'scan-dau-do.pdf',
      sizeBytes: 8192,
      title: 'Hop dong thue van phong',
      signedDate: '2026-07-01',
      status: 'archived',
      errorMessage: null,
      envelopeId: '01900000-0000-7000-8000-000000000099',
      inspectStatus: 'passed',
      extractStatus: 'scan_manual',
      extractCount: 0,
      extractedExpiryDate: null,
      extractNote: 'ai_off_scan',
      isImageOnlyScan: true,
      scanThumbnails: [
        { page: 1, dataUrl: 'data:image/png;base64,THUMB1' },
        { page: 4, dataUrl: 'data:image/png;base64,THUMB4' },
      ],
    };

    const viHtml = renderWithLocale(
      'vi',
      <BulkArchiveExternalDialog orgSlug="acme" initialItems={[scanItem]} onClose={() => {}} />,
    );

    expect(viHtml).toContain('sign-bulk-archive-scan-manual-badge');
    expect(viHtml).toContain('Tệp scan ảnh - nhập nhanh bên dưới');
    expect(viHtml).toContain('sign-bulk-archive-scan-thumbnails');
    expect(viHtml).toContain('Trang 1');
    expect(viHtml).toContain('Trang 4');
    expect(viHtml).toContain('sign-bulk-archive-manual-counterparty-input');
    expect(viHtml).toContain('sign-bulk-archive-manual-expiry-input');
    expect(viHtml).toContain('sign-bulk-archive-manual-save-btn');
    expect(viHtml).not.toContain('\u2014');
  });
});
