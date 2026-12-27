// SPDX-License-Identifier: AGPL-3.0-only
// Client-side multi-photo (.jpg/.png/.webp) validation and A4 PDF bundler for paper contract bulk archive (#12962).

export const SIGN_PHOTO_MAX_FILES = 20;
export const SIGN_PHOTO_MAX_FILE_BYTES = 10 * 1024 * 1024;
export const SIGN_PHOTO_MAX_OUTPUT_PDF_BYTES = 10 * 1024 * 1024;
export const SIGN_PHOTO_MAX_DIM_PX = 1600;
const A4_WIDTH_PT = 595.28;
const A4_HEIGHT_PT = 841.89;
const A4_MARGIN_PT = 24;

export type SignPhotoMimeType = 'image/jpeg' | 'image/png' | 'image/webp';

export interface SignEncodedJpegPage {
  jpegBytes: Uint8Array;
  widthPx: number;
  heightPx: number;
}

export type SignPhotoValidationErrorCode = 'INVALID_MAGIC_BYTES' | 'EMPTY_FILE' | 'FILE_TOO_LARGE' | 'TOO_MANY_PHOTOS' | 'PDF_TOO_LARGE';

export class SignPhotoBundleError extends Error {
  readonly code: SignPhotoValidationErrorCode;
  readonly fileName: string | null;

  constructor(code: SignPhotoValidationErrorCode, message: string, fileName: string | null = null) {
    super(message);
    this.name = 'SignPhotoBundleError';
    this.code = code;
    this.fileName = fileName;
  }
}

export function isPhotoFilenameOrMimeCandidate(file: Pick<File, 'name' | 'type'>): boolean {
  const mime = file.type.trim().toLowerCase();
  if (mime === 'image/jpeg' || mime === 'image/png' || mime === 'image/webp') {
    return true;
  }
  return /\.(?:jpe?g|png|webp)$/i.test(file.name.trim());
}

export function detectPhotoMimeFromMagicBytes(bytes: Uint8Array): SignPhotoMimeType | null {
  if (bytes.byteLength >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg';
  }
  if (
    bytes.byteLength >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return 'image/png';
  }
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
    return 'image/webp';
  }
  return null;
}

export function parseJpegDimensions(
  bytes: Uint8Array,
): { width: number; height: number; components: number } | null {
  if (detectPhotoMimeFromMagicBytes(bytes) !== 'image/jpeg') return null;
  let offset = 2;
  while (offset + 4 <= bytes.byteLength) {
    if (bytes[offset] !== 0xff) {
      offset += 1;
      continue;
    }
    while (offset < bytes.byteLength && bytes[offset] === 0xff) {
      offset += 1;
    }
    if (offset >= bytes.byteLength) break;
    const marker = bytes[offset]!;
    offset += 1;
    if (marker === 0xd9 || marker === 0xda) break;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue;
    if (offset + 2 > bytes.byteLength) break;
    const segmentLength = (bytes[offset]! << 8) | bytes[offset + 1]!;
    if (segmentLength < 2 || offset + segmentLength > bytes.byteLength) break;
    const isSof =
      (marker >= 0xc0 && marker <= 0xc3) ||
      (marker >= 0xc5 && marker <= 0xc7) ||
      (marker >= 0xc9 && marker <= 0xcb) ||
      (marker >= 0xcd && marker <= 0xcf);
    if (isSof && segmentLength >= 8) {
      const height = (bytes[offset + 3]! << 8) | bytes[offset + 4]!;
      const width = (bytes[offset + 5]! << 8) | bytes[offset + 6]!;
      const components = bytes[offset + 7]!;
      if (width > 0 && height > 0 && components > 0) return { width, height, components };
      return null;
    }
    offset += segmentLength;
  }
  return null;
}

export function hasNonDefaultExifOrientation(bytes: Uint8Array): boolean {
  if (detectPhotoMimeFromMagicBytes(bytes) !== 'image/jpeg') return false;
  let offset = 2;
  while (offset + 4 <= bytes.byteLength) {
    if (bytes[offset] !== 0xff) {
      offset += 1;
      continue;
    }
    while (offset < bytes.byteLength && bytes[offset] === 0xff) offset += 1;
    if (offset >= bytes.byteLength) break;
    const marker = bytes[offset]!;
    offset += 1;
    if (marker === 0xd9 || marker === 0xda) break;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue;
    if (offset + 2 > bytes.byteLength) break;
    const segLen = (bytes[offset]! << 8) | bytes[offset + 1]!;
    if (segLen < 2 || offset + segLen > bytes.byteLength) break;
    if (marker === 0xe1 && segLen >= 16) {
      const start = offset + 2;
      if (
        bytes[start] === 0x45 &&
        bytes[start + 1] === 0x78 &&
        bytes[start + 2] === 0x69 &&
        bytes[start + 3] === 0x66 &&
        bytes[start + 4] === 0x00 &&
        bytes[start + 5] === 0x00
      ) {
        const tiff = start + 6;
        const littleEndian = bytes[tiff] === 0x49 && bytes[tiff + 1] === 0x49;
        const bigEndian = bytes[tiff] === 0x4d && bytes[tiff + 1] === 0x4d;
        if (littleEndian || bigEndian) {
          const u16 = (pos: number) =>
            littleEndian ? bytes[pos]! | (bytes[pos + 1]! << 8) : (bytes[pos]! << 8) | bytes[pos + 1]!;
          const u32 = (pos: number) =>
            littleEndian
              ? (bytes[pos]! | (bytes[pos + 1]! << 8) | (bytes[pos + 2]! << 16) | (bytes[pos + 3]! << 24)) >>> 0
              : ((bytes[pos]! << 24) | (bytes[pos + 1]! << 16) | (bytes[pos + 2]! << 8) | bytes[pos + 3]!) >>> 0;
          const ifdOffset = tiff + u32(tiff + 4);
          if (ifdOffset + 2 <= offset + segLen) {
            const entries = u16(ifdOffset);
            for (let i = 0; i < entries; i += 1) {
              const entry = ifdOffset + 2 + i * 12;
              if (entry + 12 > offset + segLen) break;
              if (u16(entry) === 0x0112) {
                const orientation = u16(entry + 8);
                return orientation !== 1;
              }
            }
          }
        }
      }
    }
    offset += segLen;
  }
  return false;
}

export function computeA4FittedRect(
  widthPx: number,
  heightPx: number,
): { drawWidthPt: number; drawHeightPt: number; offsetXPt: number; offsetYPt: number } {
  const safeW = Math.max(1, widthPx);
  const safeH = Math.max(1, heightPx);
  const maxW = A4_WIDTH_PT - A4_MARGIN_PT * 2;
  const maxH = A4_HEIGHT_PT - A4_MARGIN_PT * 2;
  const scale = Math.min(maxW / safeW, maxH / safeH);
  const drawWidthPt = Number((safeW * scale).toFixed(2));
  const drawHeightPt = Number((safeH * scale).toFixed(2));
  const offsetXPt = Number(((A4_WIDTH_PT - drawWidthPt) / 2).toFixed(2));
  const offsetYPt = Number(((A4_HEIGHT_PT - drawHeightPt) / 2).toFixed(2));
  return { drawWidthPt, drawHeightPt, offsetXPt, offsetYPt };
}

function concatChunks(chunks: readonly Uint8Array[]): Uint8Array {
  let total = 0;
  for (const chunk of chunks) total += chunk.byteLength;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

export function buildA4PdfFromJpegPages(pages: readonly SignEncodedJpegPage[]): Uint8Array {
  if (pages.length === 0) {
    throw new SignPhotoBundleError('EMPTY_FILE', 'At least one photo page is required to build a PDF.');
  }

  const encoder = new TextEncoder();
  const chunks: Uint8Array[] = [];
  let byteOffset = 0;
  const pushBytes = (bytes: Uint8Array) => {
    chunks.push(bytes);
    byteOffset += bytes.byteLength;
  };
  const pushAscii = (text: string) => {
    pushBytes(encoder.encode(text));
  };

  pushBytes(new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34, 0x0a, 0x25, 0xe2, 0xe3, 0xcf, 0xd3, 0x0a]));

  const totalObjects = 2 + pages.length * 3;
  const offsets: number[] = Array.from({ length: totalObjects + 1 }, () => 0);

  const pageObjIds: number[] = [];
  for (let i = 0; i < pages.length; i += 1) {
    pageObjIds.push(5 + i * 3);
  }

  offsets[1] = byteOffset;
  pushAscii('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n');

  offsets[2] = byteOffset;
  pushAscii(`2 0 obj\n<< /Type /Pages /Count ${pages.length} /Kids [${pageObjIds.map((id) => `${id} 0 R`).join(' ')}] >>\nendobj\n`);

  for (let i = 0; i < pages.length; i += 1) {
    const page = pages[i]!;
    const imgObjId = 3 + i * 3;
    const contentObjId = 4 + i * 3;
    const pageObjId = 5 + i * 3;
    const { drawWidthPt, drawHeightPt, offsetXPt, offsetYPt } = computeA4FittedRect(page.widthPx, page.heightPx);

    offsets[imgObjId] = byteOffset;
    pushAscii(
      `${imgObjId} 0 obj\n` +
        `<< /Type /XObject /Subtype /Image /Width ${Math.round(page.widthPx)} /Height ${Math.round(page.heightPx)} ` +
        `/ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${page.jpegBytes.byteLength} >>\nstream\n`,
    );
    pushBytes(page.jpegBytes);
    pushAscii('\nendstream\nendobj\n');

    const contentStream = `q\n${drawWidthPt} 0 0 ${drawHeightPt} ${offsetXPt} ${offsetYPt} cm\n/Im0 Do\nQ\n`;
    const contentBytes = encoder.encode(contentStream);
    offsets[contentObjId] = byteOffset;
    pushAscii(`${contentObjId} 0 obj\n<< /Length ${contentBytes.byteLength} >>\nstream\n`);
    pushBytes(contentBytes);
    pushAscii('endstream\nendobj\n');

    offsets[pageObjId] = byteOffset;
    pushAscii(
      `${pageObjId} 0 obj\n` +
        `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${A4_WIDTH_PT} ${A4_HEIGHT_PT}] ` +
        `/Resources << /XObject << /Im0 ${imgObjId} 0 R >> >> /Contents ${contentObjId} 0 R >>\nendobj\n`,
    );
  }

  const xrefStart = byteOffset;
  pushAscii(`xref\n0 ${totalObjects + 1}\n0000000000 65535 f \n`);
  for (let objId = 1; objId <= totalObjects; objId += 1) {
    pushAscii(`${String(offsets[objId]!).padStart(10, '0')} 00000 n \n`);
  }
  pushAscii(`trailer\n<< /Size ${totalObjects + 1} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`);

  return concatChunks(chunks);
}

async function decodeImageInBrowser(blob: Blob): Promise<{ source: CanvasImageSource; width: number; height: number; close: () => void }> {
  if (typeof createImageBitmap === 'function') {
    const bitmap = await createImageBitmap(blob);
    return {
      source: bitmap,
      width: bitmap.width,
      height: bitmap.height,
      close: () => bitmap.close(),
    };
  }
  const objectUrl = URL.createObjectURL(blob);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('IMAGE_DECODE_FAILED'));
      el.src = objectUrl;
    });
    return {
      source: img,
      width: img.naturalWidth || img.width,
      height: img.naturalHeight || img.height,
      close: () => URL.revokeObjectURL(objectUrl),
    };
  } catch (err) {
    URL.revokeObjectURL(objectUrl);
    throw err;
  }
}

export async function defaultEncodePhotoToJpeg(
  bytes: Uint8Array,
  detectedMime: SignPhotoMimeType,
  maxDimPx = SIGN_PHOTO_MAX_DIM_PX,
): Promise<SignEncodedJpegPage> {
  if (detectedMime === 'image/jpeg') {
    const dims = parseJpegDimensions(bytes);
    if (
      dims &&
      dims.components === 3 &&
      dims.width <= maxDimPx &&
      dims.height <= maxDimPx &&
      !hasNonDefaultExifOrientation(bytes)
    ) {
      return { jpegBytes: bytes, widthPx: dims.width, heightPx: dims.height };
    }
  }

  if (typeof document === 'undefined') {
    throw new SignPhotoBundleError('INVALID_MAGIC_BYTES', 'Browser canvas is unavailable to convert photo to JPEG.');
  }

  const blob = new Blob([bytes as BlobPart], { type: detectedMime });
  const decoded = await decodeImageInBrowser(blob);
  try {
    const scale = Math.min(1, maxDimPx / Math.max(1, decoded.width, decoded.height));
    const targetW = Math.max(1, Math.round(decoded.width * scale));
    const targetH = Math.max(1, Math.round(decoded.height * scale));
    const canvas = document.createElement('canvas');
    canvas.width = targetW;
    canvas.height = targetH;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      throw new Error('CANVAS_2D_UNAVAILABLE');
    }
    ctx.fillStyle = 'white';
    ctx.fillRect(0, 0, targetW, targetH);
    ctx.drawImage(decoded.source, 0, 0, targetW, targetH);
    const dataUrl = canvas.toDataURL('image/jpeg', 0.85);
    const base64 = dataUrl.split(',')[1] ?? '';
    const binaryStr = atob(base64);
    const jpegBytes = new Uint8Array(binaryStr.length);
    for (let i = 0; i < binaryStr.length; i += 1) {
      jpegBytes[i] = binaryStr.charCodeAt(i);
    }
    return { jpegBytes, widthPx: targetW, heightPx: targetH };
  } finally {
    decoded.close();
  }
}

export function derivePhotoBundleFilename(files: readonly Pick<File, 'name'>[]): string {
  const first = files[0]?.name.trim() ?? '';
  const stem = first.replace(/\.(?:jpe?g|png|webp)$/i, '').trim() || 'paper-contract';
  return files.length > 1 ? `${stem}-${files.length}p.pdf` : `${stem}.pdf`;
}

export async function bundlePhotosToA4PdfFile(
  files: readonly File[],
  options?: {
    outputFileName?: string | undefined;
    maxOutputBytes?: number | undefined;
    encodePhotoToJpeg?: ((bytes: Uint8Array, mime: SignPhotoMimeType) => Promise<SignEncodedJpegPage>) | undefined;
  },
): Promise<{ file: File; pageCount: number; sourcePhotoCount: number }> {
  if (files.length === 0) {
    throw new SignPhotoBundleError('EMPTY_FILE', 'No photos selected.');
  }
  if (files.length > SIGN_PHOTO_MAX_FILES) {
    throw new SignPhotoBundleError(
      'TOO_MANY_PHOTOS',
      `Photo bundle exceeds maximum of ${SIGN_PHOTO_MAX_FILES} photos.`,
      files[SIGN_PHOTO_MAX_FILES]?.name ?? null,
    );
  }

  const encode = options?.encodePhotoToJpeg ?? defaultEncodePhotoToJpeg;
  const encodedPages: SignEncodedJpegPage[] = [];

  for (const file of files) {
    if (file.size <= 0) {
      throw new SignPhotoBundleError('EMPTY_FILE', `${file.name}: empty file.`, file.name);
    }
    if (file.size > SIGN_PHOTO_MAX_FILE_BYTES) {
      throw new SignPhotoBundleError('FILE_TOO_LARGE', `${file.name}: exceeds 10 MB limit.`, file.name);
    }
    const bytes = new Uint8Array(await file.arrayBuffer());
    const detectedMime = detectPhotoMimeFromMagicBytes(bytes);
    if (!detectedMime) {
      throw new SignPhotoBundleError(
        'INVALID_MAGIC_BYTES',
        `${file.name}: invalid image signature (expected JPEG, PNG, or WebP).`,
        file.name,
      );
    }
    let page: SignEncodedJpegPage;
    try {
      page = await encode(bytes, detectedMime);
    } catch (err) {
      if (err instanceof SignPhotoBundleError) throw err;
      throw new SignPhotoBundleError(
        'INVALID_MAGIC_BYTES',
        `${file.name}: unable to decode image bytes.`,
        file.name,
      );
    }
    if (detectPhotoMimeFromMagicBytes(page.jpegBytes) !== 'image/jpeg') {
      throw new SignPhotoBundleError('INVALID_MAGIC_BYTES', `${file.name}: failed to encode JPEG page.`, file.name);
    }
    encodedPages.push(page);
  }

  const pdfBytes = buildA4PdfFromJpegPages(encodedPages);
  const maxBytes = options?.maxOutputBytes ?? SIGN_PHOTO_MAX_OUTPUT_PDF_BYTES;
  if (pdfBytes.byteLength > maxBytes) {
    throw new SignPhotoBundleError(
      'PDF_TOO_LARGE',
      'Bundled A4 PDF exceeds the 10 MB limit. Split into smaller photo batches.',
    );
  }

  const outputName = options?.outputFileName ?? derivePhotoBundleFilename(files);
  const pdfFile = new File([pdfBytes as BlobPart], outputName, { type: 'application/pdf' });
  return {
    file: pdfFile,
    pageCount: encodedPages.length,
    sourcePhotoCount: files.length,
  };
}
