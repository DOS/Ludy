// SPDX-License-Identifier: AGPL-3.0-only
// Pure domain rules for archived electronic tax filing receipts (Wave 64b, #7930; Refs #7891):
// period validation, strict MIME + magic-byte checks (PDF/XML), 10 MB size cap, 3-state filing lifecycle,
// and amendment chain ordering. Zero DB or network dependencies.

export const TAX_FILING_RETURN_KINDS = [
  'vat_01_gtgt',
  'vat_01_cnkd',
  'pit_05_kk',
  'pit_05_qtt',
  'cit_03_tndn',
  'fs_annual',
  'fct_01_ntnn',
] as const;
export type TaxFilingReturnKind = (typeof TAX_FILING_RETURN_KINDS)[number];

export const TAX_FILING_RECEIPT_CONTENT_TYPES = [
  'application/pdf',
  'application/xml',
  'text/xml',
] as const;
export type TaxFilingReceiptContentType = (typeof TAX_FILING_RECEIPT_CONTENT_TYPES)[number];

// Only direct document uploads are allowed as tax filing receipts (excludes eSign, HR contracts, meeting media,
// social media, portal imports, invoice-correction agreements, and inbound email attachments; #8257).
export const TAX_FILING_RECEIPT_ALLOWED_FILE_SOURCES = ['upload'] as const;
export type TaxFilingReceiptAllowedFileSource = (typeof TAX_FILING_RECEIPT_ALLOWED_FILE_SOURCES)[number];

export const TAX_FILING_LIFECYCLE_STATES = ['not_filed', 'filed', 'receipt_stored'] as const;
export type TaxFilingLifecycleState = (typeof TAX_FILING_LIFECYCLE_STATES)[number];

export const TAX_FILING_RECEIPT_MAX_BYTES = 10 * 1024 * 1024;

const PERIOD_RE = /^(20[0-9]{2}|2100)(-(0[1-9]|1[0-2]|Q[1-4]))?$/;
const VAT_PERIOD_RE = /^(20[0-9]{2}|2100)-(0[1-9]|1[0-2]|Q[1-4])$/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const ISO_DATE_RE = /^(20[0-9]{2}|2100)-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])$/;

export function isValidTaxFilingPeriod(period: string): boolean {
  return PERIOD_RE.test(period);
}

export function isVatReturnPeriod(period: string): boolean {
  return VAT_PERIOD_RE.test(period);
}

export function isValidSha256Hex(hash: string): boolean {
  return SHA256_HEX_RE.test(hash);
}

export function isValidIsoDate(date: string): boolean {
  return ISO_DATE_RE.test(date);
}

export function isAllowedReceiptContentType(contentType: string): contentType is TaxFilingReceiptContentType {
  return (TAX_FILING_RECEIPT_CONTENT_TYPES as readonly string[]).includes(contentType);
}

export function isAllowedReceiptFileSource(source: string): source is TaxFilingReceiptAllowedFileSource {
  return (TAX_FILING_RECEIPT_ALLOWED_FILE_SOURCES as readonly string[]).includes(source);
}

/**
 * Checks that the stored file MIME type is allowed and matches the declared PDF/XML receipt format
 * (treating application/xml and text/xml as XML-equivalent).
 */
export function isCompatibleReceiptContentType(
  storedContentType: string,
  declaredContentType: TaxFilingReceiptContentType,
): boolean {
  if (!isAllowedReceiptContentType(storedContentType)) return false;
  if (declaredContentType === 'application/pdf') return storedContentType === 'application/pdf';
  return storedContentType === 'application/xml' || storedContentType === 'text/xml';
}

/**
 * Verifies file header magic bytes match the declared PDF or XML MIME type.
 * Rejects empty buffers, oversized payloads, and mismatched or binary-stuffed XML payloads.
 */
export function matchesReceiptMagicBytes(contentType: TaxFilingReceiptContentType, bytes: Uint8Array): boolean {
  if (bytes.byteLength === 0 || bytes.byteLength > TAX_FILING_RECEIPT_MAX_BYTES) return false;

  if (contentType === 'application/pdf') {
    // %PDF-
    return (
      bytes.byteLength >= 5 &&
      bytes[0] === 0x25 &&
      bytes[1] === 0x50 &&
      bytes[2] === 0x44 &&
      bytes[3] === 0x46 &&
      bytes[4] === 0x2d
    );
  }

  // application/xml or text/xml: skip optional UTF-8 BOM and leading ASCII whitespace, then expect '<'
  let offset = 0;
  if (bytes.byteLength >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    offset = 3;
  }
  while (offset < bytes.byteLength) {
    const b = bytes[offset];
    if (b === 0x20 || b === 0x09 || b === 0x0a || b === 0x0d) {
      offset += 1;
      continue;
    }
    break;
  }
  if (offset >= bytes.byteLength || bytes[offset] !== 0x3c) return false; // '<'

  // Reject NUL bytes in the inspected header window to catch disguised binary payloads.
  const scanLimit = Math.min(bytes.byteLength, offset + 256);
  for (let i = offset; i < scanLimit; i += 1) {
    if (bytes[i] === 0x00) return false;
  }
  return true;
}

/**
 * Deterministic 3-state filing lifecycle for a period:
 *   not_filed -> filed -> receipt_stored
 */
export function resolveTaxFilingLifecycle(input: {
  hasFiledMark: boolean;
  hasReceipt: boolean;
}): TaxFilingLifecycleState {
  if (input.hasReceipt) return 'receipt_stored';
  if (input.hasFiledMark) return 'filed';
  return 'not_filed';
}

export interface TaxFilingReceiptChainNode {
  id: string;
  supersedesReceiptId: string | null;
}

/**
 * Computes which receipts are superseded by a newer amendment in the same list.
 */
export function computeSupersededReceiptMap<T extends TaxFilingReceiptChainNode>(
  receipts: readonly T[],
): Map<string, string> {
  const supersededBy = new Map<string, string>();
  for (const r of receipts) {
    if (r.supersedesReceiptId) {
      supersededBy.set(r.supersedesReceiptId, r.id);
    }
  }
  return supersededBy;
}
