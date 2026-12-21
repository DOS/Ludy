// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for sandboxed pdf_transform (rotate, delete, reorder) inside crove-extract (Slice 97, #9615).
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { encodePdfTransformInput } from '@ludy/extract-contract';
import { parse } from '../src/parse.ts';
import { inspectPdf } from '../src/seal.ts';

async function makeThreePagePdf(): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);

  const p1 = doc.addPage([595, 842]);
  p1.drawText('Page One Content', { x: 50, y: 780, size: 14, font });

  const p2 = doc.addPage([595, 842]);
  p2.drawText('Page Two Content', { x: 50, y: 780, size: 14, font });

  const p3 = doc.addPage([842, 595]);
  p3.drawText('Page Three Landscape', { x: 50, y: 520, size: 14, font });

  return doc.save({ useObjectStreams: false });
}

describe('crove-extract pdf_transform', () => {
  it('rotates, reorders, and deletes pages, returning verified sha256 and inspect output', async () => {
    const srcBytes = await makeThreePagePdf();
    const requestBytes = encodePdfTransformInput({
      pdfBase64: Buffer.from(srcBytes).toString('base64'),
      pages: [
        { sourcePage: 3, rotateDeg: 0 },
        { sourcePage: 1, rotateDeg: 90 },
      ],
    });

    const result = await parse('pdf_transform', requestBytes);
    expect(result.ok).toBe(true);
    if (!result.ok || result.kind !== 'pdf_transform') return;

    const outBytes = new Uint8Array(Buffer.from(result.pdfBase64, 'base64'));
    expect(result.byteSize).toBe(outBytes.byteLength);
    expect(result.sha256).toBe(createHash('sha256').update(outBytes).digest('hex'));
    expect(result.inspect.pageCount).toBe(2);
    expect(result.inspect.pages[0]?.rotation).toBe(0);
    expect(result.inspect.pages[0]?.widthPt).toBeCloseTo(842, 0);
    expect(result.inspect.pages[1]?.rotation).toBe(90);

    // Output PDF must independently pass inspectPdf.
    const reinspected = await inspectPdf(outBytes);
    expect(reinspected.pageCount).toBe(2);
  });

  it('rejects out-of-range sourcePage', async () => {
    const srcBytes = await makeThreePagePdf();
    const requestBytes = encodePdfTransformInput({
      pdfBase64: Buffer.from(srcBytes).toString('base64'),
      pages: [{ sourcePage: 4, rotateDeg: 0 }],
    });

    const result = await parse('pdf_transform', requestBytes);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('invalid');
  });

  it('rejects duplicate sourcePage in contract validation', async () => {
    const srcBytes = await makeThreePagePdf();
    expect(() =>
      encodePdfTransformInput({
        pdfBase64: Buffer.from(srcBytes).toString('base64'),
        pages: [
          { sourcePage: 1, rotateDeg: 0 },
          { sourcePage: 1, rotateDeg: 90 },
        ],
      }),
    ).toThrow(/Duplicate sourcePage/);
  });

  it('rejects hostile PDF with /JavaScript before transforming pages', async () => {
    const hostilePdf = Buffer.from(
      '%PDF-1.4\n' +
        '1 0 obj\n<< /Type /Catalog /Pages 2 0 R /OpenAction << /S /JavaScript /JS (app.alert(1)) >> >>\nendobj\n' +
        '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n' +
        '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] >>\nendobj\n' +
        'xref\n0 4\n0000000000 65535 f \n0000000009 00000 n \n0000000112 00000 n \n0000000169 00000 n \n' +
        'trailer\n<< /Size 4 /Root 1 0 R >>\nstartxref\n238\n%%EOF\n',
      'latin1',
    );
    const requestBytes = encodePdfTransformInput({
      pdfBase64: hostilePdf.toString('base64'),
      pages: [{ sourcePage: 1, rotateDeg: 90 }],
    });

    const result = await parse('pdf_transform', requestBytes);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('invalid');
  });
});
