// SPDX-License-Identifier: AGPL-3.0-only
// Offline, memory-only business trip receipt/invoice extraction inside ludy-extract (#5420 Stage 8A).
// Never writes images or PDFs to disk, never spawns external OCR CLIs, and never makes network calls.
import { EXTRACT_LIMITS, type HrReceiptOcrResult } from '@ludy/extract-contract';
import { extractVietnameseReceiptFields } from '@ludy/l10n-vn';
import { HrIdOcrError, extractEmbeddedDocumentText } from './id-ocr.ts';

export class HrReceiptOcrError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'HrReceiptOcrError';
  }
}

export async function readHrReceiptOcrDocument(bytes: Uint8Array): Promise<HrReceiptOcrResult> {
  let format: HrReceiptOcrResult['format'];
  let boundedText: string;
  try {
    const out = await extractEmbeddedDocumentText(
      bytes,
      EXTRACT_LIMITS.maxReceiptOcrBytes,
      'receipt/invoice',
    );
    format = out.format;
    boundedText = out.boundedText;
  } catch (error) {
    if (error instanceof HrIdOcrError) {
      throw new HrReceiptOcrError(error.message);
    }
    throw error;
  }

  const fields = extractVietnameseReceiptFields(boundedText);
  const textSnippet = boundedText
    .replaceAll('\u0000', ' ')
    .trim()
    .slice(0, EXTRACT_LIMITS.maxReceiptTextSnippetChars);

  return {
    ok: true,
    kind: 'hr_receipt_ocr',
    format,
    textDetected: textSnippet.length > 0,
    extractedChars: boundedText.length,
    textSnippet,
    category: fields.category,
    vendorName: fields.vendorName,
    invoiceNumber: fields.invoiceNumber,
    expenseOn: fields.expenseOn,
    amount: fields.amount,
  };
}
