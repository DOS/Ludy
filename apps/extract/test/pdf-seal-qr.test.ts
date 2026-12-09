// SPDX-License-Identifier: AGPL-3.0-only
// Vector QR code rendering on the eSign Audit Certificate page (#7831, Slice 26).
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  encodePdfSealInput,
  zPdfSealCertificate,
  type PdfSealInput,
} from '@ludy/extract-contract';
import {
  PDFArray,
  PDFDocument,
  PDFName,
  PDFRawStream,
  PDFStream,
  StandardFonts,
  decodePDFRawStream,
} from 'pdf-lib';
import { sealPdf } from '../src/seal.ts';

async function makeSimplePdfBytes(): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([595.28, 841.89]);
  page.drawText('Ludy eSign Slice 26 QR Verification Test', {
    x: 48,
    y: 760,
    size: 14,
    font,
  });
  return doc.save();
}

function makeCertificate(
  sourceSha256: string,
  overrides: Partial<PdfSealInput['certificate']> = {},
): PdfSealInput['certificate'] {
  return {
    certificateCode: 'CS-7831-ABCD-EF01',
    envelopeTitle: 'Hợp đồng dịch vụ phần mềm Ludy eSign',
    sourceSha256,
    completedAtIso: '2026-12-10T08:15:00.000Z',
    eventChainTipHash: '9f8e7d6c'.repeat(8),
    signers: [
      {
        name: 'Nguyễn Minh Quân',
        roleLabel: 'Đại diện Bên A',
        maskedEmail: 'q***n@example.com',
        deliveryMode: 'email',
        otpStatus: 'verified',
        signedAtIso: '2026-12-10T08:15:00.000Z',
        ipHashPrefix: 'aabbccdd11223344',
        signatureKind: 'draw',
      },
    ],
    ...overrides,
  };
}

function decodePageContentStream(doc: PDFDocument, pageIndex: number): string {
  const page = doc.getPage(pageIndex);
  const contents = page.node.lookup(PDFName.of('Contents'));
  const chunks: string[] = [];
  const decodeOne = (obj: unknown): void => {
    if (obj instanceof PDFRawStream || obj instanceof PDFStream) {
      chunks.push(Buffer.from(decodePDFRawStream(obj as never).decode()).toString('latin1'));
    }
  };
  if (contents instanceof PDFArray) {
    for (let i = 0; i < contents.size(); i += 1) {
      decodeOne(doc.context.lookup(contents.get(i)));
    }
  } else {
    decodeOne(contents);
  }
  return chunks.join('\n');
}

function countDrawnRectangles(stream: string): number {
  // pdf-lib's page.drawRectangle emits a translated path starting with `0 0 m` and closing with `h` + `f`/`B`.
  const matches = stream.match(/\b0 0 m\b/g);
  return matches ? matches.length : 0;
}

describe('sealPdf vector QR on Audit Certificate (#7831)', () => {
  it('embeds pure-vector QR rectangles on the Audit Certificate page when verifyUrl is provided', async () => {
    const sourceBytes = await makeSimplePdfBytes();
    const sourceSha256 = createHash('sha256').update(sourceBytes).digest('hex');
    const pdfBase64 = Buffer.from(sourceBytes).toString('base64');

    const withoutQr = await sealPdf(
      encodePdfSealInput({
        pdfBase64,
        fields: [],
        certificate: makeCertificate(sourceSha256),
      }),
    );
    const withQr = await sealPdf(
      encodePdfSealInput({
        pdfBase64,
        fields: [],
        certificate: makeCertificate(sourceSha256, {
          verifyUrl: 'https://app.ludy.vn/-/sign/verify#code=CS-7831-ABCD-EF01',
        }),
      }),
    );

    expect(withoutQr.ok).toBe(true);
    expect(withQr.ok).toBe(true);
    expect(withoutQr.pageCount).toBe(2);
    expect(withQr.pageCount).toBe(2);

    const docWithoutQr = await PDFDocument.load(Buffer.from(withoutQr.sealedPdfBase64, 'base64'));
    const docWithQr = await PDFDocument.load(Buffer.from(withQr.sealedPdfBase64, 'base64'));

    const streamWithoutQr = decodePageContentStream(docWithoutQr, 1);
    const streamWithQr = decodePageContentStream(docWithQr, 1);

    const rectsWithoutQr = countDrawnRectangles(streamWithoutQr);
    const rectsWithQr = countDrawnRectangles(streamWithQr);

    // Merged horizontal black runs + white quiet-zone box add > 100 vector rectangle paths.
    expect(rectsWithQr - rectsWithoutQr).toBeGreaterThan(100);
    expect(streamWithQr).toContain('0 0 0 rg');
  });

  it('rejects non-HTTP(S) and oversized verifyUrl values in zPdfSealCertificate', () => {
    const base = makeCertificate('1a2b3c4d'.repeat(8));

    expect(
      zPdfSealCertificate.safeParse({
        ...base,
        verifyUrl: 'https://app.ludy.vn/-/sign/verify#code=CS-7831-ABCD-EF01',
      }).success,
    ).toBe(true);

    expect(
      zPdfSealCertificate.safeParse({
        ...base,
        verifyUrl: 'javascript:alert(1)',
      }).success,
    ).toBe(false);

    expect(
      zPdfSealCertificate.safeParse({
        ...base,
        verifyUrl: `https://app.ludy.vn/-/sign/verify#code=${'A'.repeat(240)}`,
      }).success,
    ).toBe(false);
  });
});
