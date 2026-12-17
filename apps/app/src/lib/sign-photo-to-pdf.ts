// SPDX-License-Identifier: AGPL-3.0-only
// Zero-dependency client-side Photo-to-PDF 1.4 (/DCTDecode) generator for eSign draft uploads (Slice 97, #9615).
// Flattens 1..20 JPEG/PNG photos via prepareSignCaptureFile (EXIF/GPS stripped, <= 2000px, JPEG 0.85),
// applies optional 90-degree rotations, and embeds each photo onto an A4 portrait or landscape page.
import { prepareSignCaptureFile } from './sign-image-capture.ts';

export const SIGN_PHOTO_PDF_MIN_PHOTOS = 1;
export const SIGN_PHOTO_PDF_MAX_PHOTOS = 20;
export const SIGN_PHOTO_PDF_MAX_BYTES = 25 * 1024 * 1024;
export const SIGN_PHOTO_ACCEPT = 'image/jpeg,image/png,.jpg,.jpeg,.png';

const A4_SHORT_PT = 595.28;
const A4_LONG_PT = 841.89;
const PAGE_MARGIN_PT = 18;
const JPEG_ROTATE_QUALITY = 0.85;

export type PhotoRotateDeg = 0 | 90 | 180 | 270;

export type PhotoToPdfErrorCode =
  | 'invalid_count'
  | 'unsupported_format'
  | 'encode_failed'
  | 'rotate_failed'
  | 'too_large';

export class PhotoToPdfError extends Error {
  readonly code: PhotoToPdfErrorCode;
  constructor(code: PhotoToPdfErrorCode, message: string) {
    super(message);
    this.name = 'PhotoToPdfError';
    this.code = code;
  }
}

export interface PhotoToPdfItem {
  readonly file: File;
  readonly rotateDeg?: PhotoRotateDeg;
}

export interface JpegPageInput {
  readonly bytes: Uint8Array;
  readonly width?: number;
  readonly height?: number;
}

const ASCII_ENCODER = new TextEncoder();

function asciiBytes(text: string): Uint8Array {
  return ASCII_ENCODER.encode(text);
}

function concatUint8Arrays(chunks: readonly Uint8Array[]): Uint8Array {
  let total = 0;
  for (const chunk of chunks) {
    total += chunk.byteLength;
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

function isSofMarker(marker: number): boolean {
  return (
    (marker >= 0xc0 && marker <= 0xc3) ||
    (marker >= 0xc5 && marker <= 0xc7) ||
    (marker >= 0xc9 && marker <= 0xcb) ||
    (marker >= 0xcd && marker <= 0xcf)
  );
}

/**
 * Parses pixel dimensions from a JPEG byte stream by locating the SOF marker.
 */
export function parseJpegDimensions(bytes: Uint8Array): { width: number; height: number } {
  if (bytes.byteLength < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) {
    throw new Error('Invalid JPEG header');
  }
  let pos = 2;
  while (pos + 3 < bytes.byteLength) {
    // Skip any 0xFF fill bytes before marker.
    while (pos < bytes.byteLength && bytes[pos] === 0xff) {
      pos += 1;
    }
    if (pos >= bytes.byteLength) break;
    const marker = bytes[pos]!;
    pos += 1;

    // Stop scanning at Start of Scan (0xDA) or End of Image (0xD9); SOF always precedes SOS.
    if (marker === 0xda || marker === 0xd9) {
      break;
    }
    // Standalone markers without length payload.
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      continue;
    }
    if (pos + 1 >= bytes.byteLength) break;
    const segmentLength = (bytes[pos]! << 8) | bytes[pos + 1]!;
    if (segmentLength < 2 || pos + segmentLength > bytes.byteLength) {
      break;
    }
    if (isSofMarker(marker)) {
      if (segmentLength < 7 || pos + 6 >= bytes.byteLength) {
        throw new Error('Truncated JPEG SOF segment');
      }
      const height = (bytes[pos + 3]! << 8) | bytes[pos + 4]!;
      const width = (bytes[pos + 5]! << 8) | bytes[pos + 6]!;
      if (width <= 0 || height <= 0) {
        throw new Error('Invalid JPEG dimensions');
      }
      return { width, height };
    }
    pos += segmentLength;
  }
  throw new Error('Could not find JPEG dimensions');
}

function fmtPdfNum(value: number): string {
  return Number.isInteger(value) ? String(value) : value.toFixed(2);
}

/**
 * Builds a clean PDF 1.4 document embedding 1..20 JPEG images via /DCTDecode,
 * each fitted proportionally on an A4 portrait or landscape page matching orientation.
 */
export function buildPdfFromJpegPages(pages: readonly JpegPageInput[]): Uint8Array {
  if (pages.length < SIGN_PHOTO_PDF_MIN_PHOTOS || pages.length > SIGN_PHOTO_PDF_MAX_PHOTOS) {
    throw new Error(
      `Photo count must be between ${SIGN_PHOTO_PDF_MIN_PHOTOS} and ${SIGN_PHOTO_PDF_MAX_PHOTOS}`,
    );
  }

  const resolvedPages = pages.map((page, idx) => {
    if (page.bytes.byteLength === 0) {
      throw new Error(`Photo ${idx + 1} is empty`);
    }
    const parsed = parseJpegDimensions(page.bytes);
    const width = page.width && page.width > 0 ? Math.round(page.width) : parsed.width;
    const height = page.height && page.height > 0 ? Math.round(page.height) : parsed.height;
    return { bytes: page.bytes, width, height };
  });

  const chunks: Uint8Array[] = [];
  let cursor = 0;
  const push = (chunk: Uint8Array) => {
    chunks.push(chunk);
    cursor += chunk.byteLength;
  };
  const pushAscii = (text: string) => push(asciiBytes(text));

  // PDF 1.4 header + binary comment marker.
  push(new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34, 0x0a, 0x25, 0xe2, 0xe3, 0xcf, 0xd3, 0x0a]));

  const pageCount = resolvedPages.length;
  const totalObjects = 2 + pageCount * 3;
  const offsets: number[] = Array.from({ length: totalObjects + 1 }, () => 0);

  const pageObjRefs = resolvedPages.map((_, idx) => `${3 + idx * 3} 0 R`).join(' ');

  // Object 1: Catalog
  offsets[1] = cursor;
  pushAscii('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n');

  // Object 2: Pages
  offsets[2] = cursor;
  pushAscii(`2 0 obj\n<< /Type /Pages /Kids [${pageObjRefs}] /Count ${pageCount} >>\nendobj\n`);

  for (let i = 0; i < pageCount; i += 1) {
    const img = resolvedPages[i]!;
    const pageObjId = 3 + i * 3;
    const imageObjId = pageObjId + 1;
    const contentObjId = pageObjId + 2;

    const isLandscape = img.width > img.height;
    const pageW = isLandscape ? A4_LONG_PT : A4_SHORT_PT;
    const pageH = isLandscape ? A4_SHORT_PT : A4_LONG_PT;
    const maxDrawW = pageW - PAGE_MARGIN_PT * 2;
    const maxDrawH = pageH - PAGE_MARGIN_PT * 2;
    const scale = Math.min(maxDrawW / img.width, maxDrawH / img.height);
    const drawW = img.width * scale;
    const drawH = img.height * scale;
    const drawX = (pageW - drawW) / 2;
    const drawY = (pageH - drawH) / 2;

    // Page object
    offsets[pageObjId] = cursor;
    pushAscii(
      `${pageObjId} 0 obj\n` +
        `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${fmtPdfNum(pageW)} ${fmtPdfNum(pageH)}] ` +
        `/Resources << /XObject << /Im0 ${imageObjId} 0 R >> >> /Contents ${contentObjId} 0 R >>\n` +
        'endobj\n',
    );

    // Image XObject (/DCTDecode)
    offsets[imageObjId] = cursor;
    pushAscii(
      `${imageObjId} 0 obj\n` +
        `<< /Type /XObject /Subtype /Image /Width ${img.width} /Height ${img.height} ` +
        `/ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${img.bytes.byteLength} >>\n` +
        'stream\n',
    );
    push(img.bytes);
    pushAscii('\nendstream\nendobj\n');

    // Content stream
    const streamText = `q\n${fmtPdfNum(drawW)} 0 0 ${fmtPdfNum(drawH)} ${fmtPdfNum(drawX)} ${fmtPdfNum(drawY)} cm\n/Im0 Do\nQ\n`;
    const streamBytes = asciiBytes(streamText);
    offsets[contentObjId] = cursor;
    pushAscii(`${contentObjId} 0 obj\n<< /Length ${streamBytes.byteLength} >>\nstream\n`);
    push(streamBytes);
    pushAscii('endstream\nendobj\n');
  }

  const xrefOffset = cursor;
  pushAscii(`xref\n0 ${totalObjects + 1}\n`);
  pushAscii('0000000000 65535 f \n');
  for (let objId = 1; objId <= totalObjects; objId += 1) {
    const off = offsets[objId] ?? 0;
    pushAscii(`${String(off).padStart(10, '0')} 00000 n \n`);
  }
  pushAscii(`trailer\n<< /Size ${totalObjects + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`);

  const pdfBytes = concatUint8Arrays(chunks);
  if (pdfBytes.byteLength > SIGN_PHOTO_PDF_MAX_BYTES) {
    throw new Error('Generated PDF exceeds 25 MiB limit');
  }
  return pdfBytes;
}

async function rotateJpegFile(file: File, rotateDeg: PhotoRotateDeg): Promise<File> {
  if (rotateDeg === 0) return file;
  if (
    typeof document === 'undefined' ||
    typeof document.createElement !== 'function' ||
    typeof createImageBitmap !== 'function'
  ) {
    throw new PhotoToPdfError('rotate_failed', 'Browser canvas API unavailable for photo rotation');
  }
  let bitmap: ImageBitmap | null = null;
  let canvas: HTMLCanvasElement | null = null;
  try {
    bitmap = await createImageBitmap(file);
    const swap = rotateDeg === 90 || rotateDeg === 270;
    canvas = document.createElement('canvas');
    canvas.width = swap ? bitmap.height : bitmap.width;
    canvas.height = swap ? bitmap.width : bitmap.height;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      throw new PhotoToPdfError('rotate_failed', 'Could not initialize 2D canvas context');
    }
    ctx.fillStyle = 'white';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.translate(canvas.width / 2, canvas.height / 2);
    ctx.rotate((rotateDeg * Math.PI) / 180);
    ctx.drawImage(bitmap, -bitmap.width / 2, -bitmap.height / 2);
    if (typeof canvas.toBlob !== 'function') {
      throw new PhotoToPdfError('rotate_failed', 'Canvas toBlob is unavailable');
    }
    const targetCanvas = canvas;
    const blob = await new Promise<Blob | null>((resolve) => {
      targetCanvas.toBlob((out) => resolve(out), 'image/jpeg', JPEG_ROTATE_QUALITY);
    });
    if (!blob || blob.size === 0) {
      throw new PhotoToPdfError('rotate_failed', 'Failed to encode rotated JPEG');
    }
    return new File([blob], file.name, { type: 'image/jpeg', lastModified: Date.now() });
  } catch (error) {
    if (error instanceof PhotoToPdfError) throw error;
    throw new PhotoToPdfError('rotate_failed', 'Failed to rotate photo');
  } finally {
    if (canvas) {
      canvas.width = 0;
      canvas.height = 0;
    }
    if (bitmap && typeof bitmap.close === 'function') {
      try {
        bitmap.close();
      } catch {
        // Ignore close errors.
      }
    }
  }
}

export function isSupportedPhotoFile(file: Pick<File, 'type' | 'name'>): boolean {
  const mime = file.type.trim().toLowerCase();
  if (mime === 'image/jpeg' || mime === 'image/png') return true;
  const lower = file.name.trim().toLowerCase();
  return lower.endsWith('.jpg') || lower.endsWith('.jpeg') || lower.endsWith('.png');
}

function defaultPhotoPdfFilename(firstPhotoName: string): string {
  const trimmed = firstPhotoName.trim();
  if (!trimmed) return 'scanned-document.pdf';
  const dotIdx = trimmed.lastIndexOf('.');
  const stem = (dotIdx > 0 ? trimmed.slice(0, dotIdx) : trimmed).replace(/[^a-zA-Z0-9._-]+/g, '-').slice(0, 80);
  return `${stem || 'scanned-document'}.pdf`;
}

function normalizePhotoFileMime(file: File): File {
  const mime = file.type.trim().toLowerCase();
  if (mime === 'image/jpeg' || mime === 'image/png') return file;
  const lower = file.name.trim().toLowerCase();
  if (lower.endsWith('.png')) {
    return new File([file], file.name, { type: 'image/png', lastModified: file.lastModified });
  }
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) {
    return new File([file], file.name, { type: 'image/jpeg', lastModified: file.lastModified });
  }
  return file;
}

/**
 * Converts 1..20 JPEG/PNG photos into a single clean A4 PDF File suitable for the existing
 * POST /api/files -> sign.envelope.create -> crove-extract pdf_inspect pipeline.
 */
export async function convertPhotosToPdfFile(
  items: readonly PhotoToPdfItem[],
  filename?: string,
): Promise<File> {
  if (items.length < SIGN_PHOTO_PDF_MIN_PHOTOS || items.length > SIGN_PHOTO_PDF_MAX_PHOTOS) {
    throw new Error(
      `Photo count must be between ${SIGN_PHOTO_PDF_MIN_PHOTOS} and ${SIGN_PHOTO_PDF_MAX_PHOTOS}`,
    );
  }
  const pages: JpegPageInput[] = [];
  for (const item of items) {
    if (!isSupportedPhotoFile(item.file)) {
      throw new PhotoToPdfError('unsupported_format', `Unsupported photo format: ${item.file.name}`);
    }
    const normalized = normalizePhotoFileMime(item.file);
    const flattened = await prepareSignCaptureFile(normalized);
    if (flattened.type.trim().toLowerCase() !== 'image/jpeg') {
      throw new PhotoToPdfError('encode_failed', `Failed to flatten photo to JPEG: ${item.file.name}`);
    }
    const oriented = await rotateJpegFile(flattened, item.rotateDeg ?? 0);
    const bytes = new Uint8Array(await oriented.arrayBuffer());
    if (bytes.byteLength < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) {
      throw new PhotoToPdfError('encode_failed', `Prepared photo is not a valid JPEG: ${item.file.name}`);
    }
    pages.push({ bytes });
  }
  const pdfBytes = buildPdfFromJpegPages(pages);
  const outName = filename?.trim() || defaultPhotoPdfFilename(items[0]?.file.name ?? '');
  const finalName = outName.toLowerCase().endsWith('.pdf') ? outName : `${outName}.pdf`;
  return new File([pdfBytes.slice().buffer], finalName, {
    type: 'application/pdf',
    lastModified: Date.now(),
  });
}
