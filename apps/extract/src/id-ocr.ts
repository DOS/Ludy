// SPDX-License-Identifier: AGPL-3.0-only
// Offline, memory-only CCCD / BHXH document extraction inside ludy-extract.
// Never writes images to disk, never spawns external OCR CLIs, and never makes network calls.
import { inflateSync } from 'node:zlib';
import {
  EXTRACT_LIMITS,
  type HrIdOcrFormat,
  type HrIdOcrResult,
} from '@ludy/extract-contract';
import { extractVietnameseIdDocumentFields } from '@ludy/l10n-vn';

export class HrIdOcrError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'HrIdOcrError';
  }
}

const MAX_DIMENSION = 16_384;
const MAX_PDF_PAGES = 10;
const MAX_ZTXT_BYTES = 128 * 1024;
const PDF_MAGIC = [0x25, 0x50, 0x44, 0x46, 0x2d]; // %PDF-
const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

function startsWith(bytes: Uint8Array, prefix: readonly number[]): boolean {
  if (bytes.byteLength < prefix.length) return false;
  for (let i = 0; i < prefix.length; i += 1) {
    if (bytes[i] !== prefix[i]) return false;
  }
  return true;
}

function readUint32BE(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset] ?? 0) * 16_777_216) +
    ((bytes[offset + 1] ?? 0) << 16) +
    ((bytes[offset + 2] ?? 0) << 8) +
    (bytes[offset + 3] ?? 0)
  );
}

function readUint32LE(bytes: Uint8Array, offset: number): number {
  return (
    (bytes[offset] ?? 0) +
    ((bytes[offset + 1] ?? 0) << 8) +
    ((bytes[offset + 2] ?? 0) << 16) +
    ((bytes[offset + 3] ?? 0) * 16_777_216)
  );
}

function readUint16BE(bytes: Uint8Array, offset: number): number {
  return ((bytes[offset] ?? 0) << 8) | (bytes[offset + 1] ?? 0);
}

export function detectHrIdFormat(bytes: Uint8Array): HrIdOcrFormat | null {
  if (startsWith(bytes, PDF_MAGIC)) return 'pdf';
  if (startsWith(bytes, PNG_MAGIC)) return 'png';
  if (bytes.byteLength >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'jpeg';
  if (
    bytes.byteLength >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return 'webp';
  }
  return null;
}

function decodeUtf8Loose(bytes: Uint8Array): string {
  return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
}

function decodeLatin1(bytes: Uint8Array): string {
  return new TextDecoder('latin1').decode(bytes);
}

function stripXmpXmlTags(raw: string): string {
  // Linear scan stripping XML tags without nested regexes.
  if (!raw.includes('<')) return raw;
  let out = '';
  let inTag = false;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (ch === '<') {
      inTag = true;
      out += '\n';
    } else if (ch === '>') {
      inTag = false;
    } else if (!inTag) {
      out += ch;
    }
  }
  return out;
}

function readPngEmbeddedText(bytes: Uint8Array): string {
  if (bytes.byteLength < 8 + 12 + 13) {
    throw new HrIdOcrError('Invalid PNG file: truncated header');
  }
  const chunks: string[] = [];
  let offset = 8;
  let sawIhdr = false;
  let sawIend = false;
  let totalTextBytes = 0;

  while (offset + 12 <= bytes.byteLength) {
    const length = readUint32BE(bytes, offset);
    if (length > bytes.byteLength - offset - 12) {
      throw new HrIdOcrError('Invalid PNG file: truncated chunk');
    }
    const type = String.fromCharCode(
      bytes[offset + 4] ?? 0,
      bytes[offset + 5] ?? 0,
      bytes[offset + 6] ?? 0,
      bytes[offset + 7] ?? 0,
    );
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    const data = bytes.subarray(dataStart, dataEnd);

    if (!sawIhdr) {
      if (type !== 'IHDR' || length !== 13) {
        throw new HrIdOcrError('Invalid PNG file: missing IHDR');
      }
      const width = readUint32BE(data, 0);
      const height = readUint32BE(data, 4);
      if (width < 1 || height < 1 || width > MAX_DIMENSION || height > MAX_DIMENSION) {
        throw new HrIdOcrError('Invalid PNG dimensions');
      }
      sawIhdr = true;
    } else if (type === 'tEXt' && totalTextBytes < MAX_ZTXT_BYTES) {
      const nul = data.indexOf(0);
      const text = nul >= 0 ? decodeLatin1(data.subarray(nul + 1)) : decodeLatin1(data);
      const cleaned = stripXmpXmlTags(text).trim();
      if (cleaned) {
        chunks.push(cleaned);
        totalTextBytes += cleaned.length;
      }
    } else if (type === 'zTXt' && totalTextBytes < MAX_ZTXT_BYTES) {
      const nul = data.indexOf(0);
      if (nul >= 0 && nul + 2 <= data.byteLength && data[nul + 1] === 0) {
        try {
          const inflated = inflateSync(data.subarray(nul + 2), { maxOutputLength: MAX_ZTXT_BYTES });
          const cleaned = stripXmpXmlTags(decodeLatin1(inflated)).trim();
          if (cleaned) {
            chunks.push(cleaned);
            totalTextBytes += cleaned.length;
          }
        } catch {
          // Ignore malformed optional metadata chunk
        }
      }
    } else if (type === 'iTXt' && totalTextBytes < MAX_ZTXT_BYTES) {
      const nul1 = data.indexOf(0);
      if (nul1 >= 0 && nul1 + 3 < data.byteLength) {
        const compFlag = data[nul1 + 1];
        const nul2 = data.indexOf(0, nul1 + 3);
        const nul3 = nul2 >= 0 ? data.indexOf(0, nul2 + 1) : -1;
        if (nul3 >= 0 && nul3 + 1 <= data.byteLength) {
          const payload = data.subarray(nul3 + 1);
          try {
            const raw =
              compFlag === 1
                ? decodeUtf8Loose(inflateSync(payload, { maxOutputLength: MAX_ZTXT_BYTES }))
                : decodeUtf8Loose(payload);
            const cleaned = stripXmpXmlTags(raw).trim();
            if (cleaned) {
              chunks.push(cleaned);
              totalTextBytes += cleaned.length;
            }
          } catch {
            // Ignore malformed optional iTXt chunk
          }
        }
      }
    } else if (type === 'IEND') {
      sawIend = true;
      break;
    }

    offset = dataEnd + 4;
  }

  if (!sawIhdr || !sawIend) {
    throw new HrIdOcrError('Invalid PNG structure');
  }
  return chunks.join('\n');
}

function isJpegSofMarker(marker: number): boolean {
  return (
    (marker >= 0xc0 && marker <= 0xc3) ||
    (marker >= 0xc5 && marker <= 0xc7) ||
    (marker >= 0xc9 && marker <= 0xcb) ||
    (marker >= 0xcd && marker <= 0xcf)
  );
}

function readJpegEmbeddedText(bytes: Uint8Array): string {
  if (bytes.byteLength < 4) throw new HrIdOcrError('Invalid JPEG file');
  let offset = 2;
  let sawSof = false;
  const chunks: string[] = [];
  let totalTextBytes = 0;

  while (offset + 1 < bytes.byteLength) {
    if (bytes[offset] !== 0xff) {
      throw new HrIdOcrError('Invalid JPEG marker stream');
    }
    while (offset < bytes.byteLength && bytes[offset] === 0xff) {
      offset += 1;
    }
    if (offset >= bytes.byteLength) break;
    const marker = bytes[offset] ?? 0;
    offset += 1;

    if (marker === 0xd9) break; // EOI
    if (marker === 0xda) break; // SOS: image scan data starts
    if (marker === 0x00 || (marker >= 0xd0 && marker <= 0xd8)) continue;

    if (offset + 2 > bytes.byteLength) {
      throw new HrIdOcrError('Invalid JPEG segment length');
    }
    const segLen = readUint16BE(bytes, offset);
    if (segLen < 2 || offset + segLen > bytes.byteLength) {
      throw new HrIdOcrError('Invalid JPEG segment bounds');
    }
    const segData = bytes.subarray(offset + 2, offset + segLen);

    if (isJpegSofMarker(marker) && segData.byteLength >= 5) {
      const height = readUint16BE(segData, 1);
      const width = readUint16BE(segData, 3);
      if (width < 1 || height < 1 || width > MAX_DIMENSION || height > MAX_DIMENSION) {
        throw new HrIdOcrError('Invalid JPEG dimensions');
      }
      sawSof = true;
    } else if (marker === 0xfe && totalTextBytes < MAX_ZTXT_BYTES) {
      const cleaned = decodeUtf8Loose(segData).trim();
      if (cleaned) {
        chunks.push(cleaned);
        totalTextBytes += cleaned.length;
      }
    } else if (marker === 0xe1 && totalTextBytes < MAX_ZTXT_BYTES) {
      const xmpPrefix = 'http://ns.adobe.com/xap/1.0/\0';
      const head = decodeLatin1(segData.subarray(0, Math.min(segData.byteLength, xmpPrefix.length)));
      if (head === xmpPrefix) {
        const cleaned = stripXmpXmlTags(decodeUtf8Loose(segData.subarray(xmpPrefix.length))).trim();
        if (cleaned) {
          chunks.push(cleaned);
          totalTextBytes += cleaned.length;
        }
      }
    }

    offset += segLen;
  }

  if (!sawSof) {
    throw new HrIdOcrError('Invalid JPEG file: missing frame header');
  }
  return chunks.join('\n');
}

function readWebpEmbeddedText(bytes: Uint8Array): string {
  if (bytes.byteLength < 20) throw new HrIdOcrError('Invalid WebP file');
  const riffSize = readUint32LE(bytes, 4);
  if (riffSize + 8 > bytes.byteLength) {
    throw new HrIdOcrError('Invalid WebP RIFF size');
  }
  let offset = 12;
  let sawImageChunk = false;
  const chunks: string[] = [];
  let totalTextBytes = 0;

  while (offset + 8 <= bytes.byteLength) {
    const fourcc = String.fromCharCode(
      bytes[offset] ?? 0,
      bytes[offset + 1] ?? 0,
      bytes[offset + 2] ?? 0,
      bytes[offset + 3] ?? 0,
    );
    const size = readUint32LE(bytes, offset + 4);
    const dataStart = offset + 8;
    const dataEnd = dataStart + size;
    if (dataEnd > bytes.byteLength) {
      throw new HrIdOcrError('Invalid WebP chunk size');
    }
    if (fourcc === 'VP8 ' || fourcc === 'VP8L' || fourcc === 'VP8X') {
      sawImageChunk = true;
    } else if (fourcc === 'XMP ' && totalTextBytes < MAX_ZTXT_BYTES) {
      const cleaned = stripXmpXmlTags(decodeUtf8Loose(bytes.subarray(dataStart, dataEnd))).trim();
      if (cleaned) {
        chunks.push(cleaned);
        totalTextBytes += cleaned.length;
      }
    }
    offset = dataEnd + (size % 2);
  }

  if (!sawImageChunk) {
    throw new HrIdOcrError('Invalid WebP file: missing image chunk');
  }
  return chunks.join('\n');
}

async function readPdfEmbeddedText(bytes: Uint8Array): Promise<string> {
  const { extractText, getDocumentProxy } = await import('unpdf');
  const pdf = await getDocumentProxy(bytes, { isEvalSupported: false } as Parameters<typeof getDocumentProxy>[1]);
  const totalPages = pdf.numPages;
  if (totalPages < 1 || totalPages > MAX_PDF_PAGES) {
    throw new HrIdOcrError(`ID/BHXH PDF must have 1 to ${MAX_PDF_PAGES} pages`);
  }

  const pageChunks: string[] = [];
  for (let pageNum = 1; pageNum <= totalPages; pageNum += 1) {
    const pageProxy = await pdf.getPage(pageNum);
    const textContent = await pageProxy.getTextContent();
    let pageText = '';
    let lastY: number | null = null;
    for (const entry of textContent.items) {
      if ('str' in entry && typeof entry.str === 'string') {
        const y =
          Array.isArray(entry.transform) && typeof entry.transform[5] === 'number'
            ? entry.transform[5]
            : null;
        if (lastY !== null && y !== null && Math.abs(y - lastY) > 2 && !pageText.endsWith('\n')) {
          pageText += '\n';
        }
        pageText += entry.str + (entry.hasEOL ? '\n' : ' ');
        if (y !== null) lastY = y;
      }
    }
    if (pageText.trim()) pageChunks.push(pageText.trim());
  }

  const reconstructed = pageChunks.join('\n').trim();
  if (reconstructed) {
    return reconstructed.slice(0, EXTRACT_LIMITS.maxTextChars);
  }

  const { text } = await extractText(pdf, { mergePages: false });
  const joined = Array.isArray(text) ? text.join('\n') : text;
  return joined.slice(0, EXTRACT_LIMITS.maxTextChars);
}

export async function extractEmbeddedDocumentText(
  bytes: Uint8Array,
  maxBytes: number,
  label: string,
): Promise<{ format: HrIdOcrFormat; boundedText: string }> {
  if (bytes.byteLength === 0) {
    throw new HrIdOcrError(`Empty ${label} document`);
  }
  if (bytes.byteLength > maxBytes) {
    throw new HrIdOcrError(`${label} document exceeds 5 MiB limit`);
  }
  const format = detectHrIdFormat(bytes);
  if (!format) {
    throw new HrIdOcrError(`Unsupported ${label} file format (expected PDF, PNG, JPEG, or WebP)`);
  }

  let extractedText = '';
  if (format === 'pdf') extractedText = await readPdfEmbeddedText(bytes);
  else if (format === 'png') extractedText = readPngEmbeddedText(bytes);
  else if (format === 'jpeg') extractedText = readJpegEmbeddedText(bytes);
  else extractedText = readWebpEmbeddedText(bytes);

  return {
    format,
    boundedText: extractedText.slice(0, EXTRACT_LIMITS.maxTextChars),
  };
}

export async function readHrIdOcrDocument(bytes: Uint8Array): Promise<HrIdOcrResult> {
  const { format, boundedText } = await extractEmbeddedDocumentText(
    bytes,
    EXTRACT_LIMITS.maxIdOcrBytes,
    'ID/BHXH',
  );
  const fields = extractVietnameseIdDocumentFields(boundedText);

  return {
    ok: true,
    kind: 'hr_id_ocr',
    format,
    documentKind: fields.documentKind,
    textDetected: boundedText.trim().length > 0,
    extractedChars: boundedText.length,
    displayName: fields.displayName,
    idNumber: fields.idNumber,
    birthDate: fields.birthDate,
    address: fields.address,
    socialInsuranceNo: fields.socialInsuranceNo,
  };
}
