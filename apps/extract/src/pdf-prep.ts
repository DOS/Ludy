// SPDX-License-Identifier: AGPL-3.0-only
// Sandboxed pre-send PDF page transform (rotate, delete, reorder) for eSign drafts (Slice 97, #9615).
// Runs strictly inside crove-extract: inspects source bytes first, rebuilds a clean PDFDocument, and re-inspects output.
import { createHash } from 'node:crypto';
import {
  EXTRACT_LIMITS,
  decodePdfTransformInput,
  type PdfTransformResult,
} from '@ludy/extract-contract';
import { PDFDocument, degrees } from 'pdf-lib';
import { PdfSignError, inspectPdf } from './seal.ts';

export async function transformPdfPages(inputBytes: Uint8Array): Promise<PdfTransformResult> {
  const input = decodePdfTransformInput(inputBytes);
  const sourceBytes = new Uint8Array(Buffer.from(input.pdfBase64, 'base64'));
  if (sourceBytes.byteLength === 0) {
    throw new PdfSignError('Tệp PDF nguồn rỗng');
  }
  if (sourceBytes.byteLength > EXTRACT_LIMITS.maxFileBytes) {
    throw new PdfSignError('Tệp PDF nguồn vượt quá giới hạn 25 MiB');
  }

  // Mandatory security gate: inspect the source PDF before touching pages (rejects encrypted, JS, XFA, forbidden dicts, oversized graphs).
  const sourceInspect = await inspectPdf(sourceBytes);

  for (const op of input.pages) {
    if (op.sourcePage < 1 || op.sourcePage > sourceInspect.pageCount) {
      throw new PdfSignError(
        `Trang nguồn ${op.sourcePage} vượt quá số trang của tệp PDF (${sourceInspect.pageCount})`,
      );
    }
  }

  let srcDoc: PDFDocument;
  try {
    srcDoc = await PDFDocument.load(sourceBytes, {
      ignoreEncryption: false,
      updateMetadata: false,
    });
  } catch {
    throw new PdfSignError('Không thể đọc tệp PDF nguồn để chỉnh sửa trang');
  }

  if (srcDoc.getPageCount() !== sourceInspect.pageCount) {
    throw new PdfSignError('Số trang tệp PDF không nhất quán khi tải');
  }

  const outDoc = await PDFDocument.create();
  const sourceIndices = input.pages.map((op) => op.sourcePage - 1);
  const copiedPages = await outDoc.copyPages(srcDoc, sourceIndices);

  for (let i = 0; i < copiedPages.length; i += 1) {
    const page = copiedPages[i];
    const op = input.pages[i];
    if (!page || !op) continue;
    const origAngle = page.getRotation().angle;
    const nextAngle = (((origAngle + op.rotateDeg) % 360) + 360) % 360;
    page.setRotation(degrees(nextAngle));
    outDoc.addPage(page);
  }

  const outBytes = await outDoc.save({ useObjectStreams: false });
  if (outBytes.byteLength === 0) {
    throw new PdfSignError('Tệp PDF sau khi chỉnh sửa bị rỗng');
  }
  if (outBytes.byteLength > EXTRACT_LIMITS.maxFileBytes) {
    throw new PdfSignError('Tệp PDF sau khi chỉnh sửa vượt quá giới hạn 25 MiB');
  }

  // Re-run full inspection on the rebuilt PDF so returned page dimensions, rotations, text, and detected tags are verified.
  const outInspect = await inspectPdf(outBytes);
  if (outInspect.pageCount !== input.pages.length) {
    throw new PdfSignError('Số trang tệp PDF sau khi chỉnh sửa không khớp yêu cầu');
  }

  const sha256 = createHash('sha256').update(outBytes).digest('hex');
  return {
    ok: true,
    kind: 'pdf_transform',
    pdfBase64: Buffer.from(outBytes).toString('base64'),
    sha256,
    byteSize: outBytes.byteLength,
    inspect: outInspect,
  };
}
