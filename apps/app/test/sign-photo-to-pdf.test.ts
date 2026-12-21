// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for zero-dependency client-side Photo-to-PDF 1.4 (/DCTDecode) generator (Slice 97, #9615).
import { describe, expect, it } from 'vitest';
import {
  SIGN_PHOTO_PDF_MAX_PHOTOS,
  buildPdfFromJpegPages,
  isSupportedPhotoFile,
  parseJpegDimensions,
} from '../src/lib/sign-photo-to-pdf.ts';

function makeMinimalJpeg(width: number, height: number): Uint8Array {
  // Minimal valid JPEG SOI + SOF0 (Baseline DCT) + EOI marker stream for unit testing dimensions & embedding.
  return new Uint8Array([
    0xff, 0xd8, // SOI
    0xff, 0xc0, // SOF0
    0x00, 0x11, // length = 17
    0x08, // precision = 8 bits
    (height >> 8) & 0xff,
    height & 0xff,
    (width >> 8) & 0xff,
    width & 0xff,
    0x03, // 3 components (YCbCr)
    0x01, 0x11, 0x00,
    0x02, 0x11, 0x00,
    0x03, 0x11, 0x00,
    0xff, 0xd9, // EOI
  ]);
}

describe('sign-photo-to-pdf', () => {
  it('parses JPEG dimensions from SOF0 marker and rejects invalid headers', () => {
    const portrait = makeMinimalJpeg(1200, 1600);
    expect(parseJpegDimensions(portrait)).toEqual({ width: 1200, height: 1600 });

    const landscape = makeMinimalJpeg(1920, 1080);
    expect(parseJpegDimensions(landscape)).toEqual({ width: 1920, height: 1080 });

    expect(() => parseJpegDimensions(new Uint8Array([0x89, 0x50, 0x4e, 0x47]))).toThrow('Invalid JPEG header');
  });

  it('builds a valid PDF 1.4 with /DCTDecode matching A4 portrait and landscape orientations', () => {
    const portraitJpeg = makeMinimalJpeg(1000, 1500);
    const landscapeJpeg = makeMinimalJpeg(1600, 900);

    const pdfBytes = buildPdfFromJpegPages([{ bytes: portraitJpeg }, { bytes: landscapeJpeg }]);
    const pdfText = new TextDecoder('latin1').decode(pdfBytes);

    expect(pdfText.startsWith('%PDF-1.4\n')).toBe(true);
    expect(pdfText).toContain('/Type /Catalog /Pages 2 0 R');
    expect(pdfText).toContain('/Count 2');
    expect(pdfText).toContain('/MediaBox [0 0 595.28 841.89]');
    expect(pdfText).toContain('/MediaBox [0 0 841.89 595.28]');
    expect(pdfText).toContain('/Filter /DCTDecode');
    expect(pdfText).toContain('/Width 1000 /Height 1500');
    expect(pdfText).toContain('/Width 1600 /Height 900');
    expect(pdfText).toContain('xref\n0 9\n');
    expect(pdfText).toContain('startxref\n');
    expect(pdfText.trimEnd().endsWith('%%EOF')).toBe(true);
  });

  it('enforces 1..20 photo bounds', () => {
    expect(() => buildPdfFromJpegPages([])).toThrow('Photo count must be between 1 and 20');

    const jpeg = makeMinimalJpeg(800, 1000);
    const tooMany = Array.from({ length: SIGN_PHOTO_PDF_MAX_PHOTOS + 1 }, () => ({ bytes: jpeg }));
    expect(() => buildPdfFromJpegPages(tooMany)).toThrow('Photo count must be between 1 and 20');

    const maxAllowed = Array.from({ length: SIGN_PHOTO_PDF_MAX_PHOTOS }, () => ({ bytes: jpeg }));
    const pdf = buildPdfFromJpegPages(maxAllowed);
    expect(new TextDecoder('latin1').decode(pdf)).toContain('/Count 20');
  });

  it('detects supported JPEG and PNG photo files only', () => {
    expect(isSupportedPhotoFile({ type: 'image/jpeg', name: 'scan.jpg' })).toBe(true);
    expect(isSupportedPhotoFile({ type: 'image/png', name: 'scan.png' })).toBe(true);
    expect(isSupportedPhotoFile({ type: '', name: 'PHOTO.JPEG' })).toBe(true);
    expect(isSupportedPhotoFile({ type: 'application/pdf', name: 'doc.pdf' })).toBe(false);
    expect(isSupportedPhotoFile({ type: 'image/gif', name: 'anim.gif' })).toBe(false);
  });
});
