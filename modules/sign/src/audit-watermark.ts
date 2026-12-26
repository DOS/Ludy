// SPDX-License-Identifier: AGPL-3.0-only
// Deterministic pure-TypeScript watermarked KYC/ID Audit Dossier PDF builder (#11873).
// Embeds attached CCCD / DKKD PNG & JPEG images onto A4 evidence pages with a crisp, purpose-bound
// diagonal watermark ("Chỉ dùng cho hợp đồng #<mã> trên Ludy - <ngày>") using embedded Be Vietnam Pro fonts.
// Zero external packages, $0 AGPL self-host, 100% deterministic with AI off.
import { inflateSync } from 'node:zlib';
import { cleanPdfText, signContractFonts } from './pdf/fonts.ts';
import { SIGN_PDF_A4_HEIGHT, SIGN_PDF_A4_WIDTH, SignPdfDocument, type SignPdfImageInput } from './pdf/writer.ts';

const MAX_IMAGE_DIM = 16_384;
const MAX_JPEG_PIXELS = 64_000_000;
const MAX_PNG_PIXELS = 8_000_000;
export const SIGN_KYC_PDF_MAX_PNG_PIXELS = 24_000_000;
const MAX_PNG_INFLATED_BYTES = 32 * 1024 * 1024;
const PNG_MAGIC = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a);

export interface WatermarkedKycAttachmentInput {
  readonly filename: string;
  readonly contentType: string;
  readonly sha256: string;
  readonly fieldLabel?: string | null | undefined;
  readonly signerName?: string | null | undefined;
  readonly bytes: Uint8Array;
}

export interface WatermarkedKycAuditPdfInput {
  readonly envelopeId: string;
  readonly envelopeTitle: string;
  readonly certificateCode: string | null;
  readonly signingDateIso: string;
  readonly locale?: 'vi' | 'en' | undefined;
  readonly attachments: readonly WatermarkedKycAttachmentInput[];
  readonly pngPixelBudget?: { remaining: number } | undefined;
}

export function normalizeKycContractRef(certificateCode: string | null | undefined, envelopeId: string): string {
  const raw = (certificateCode?.trim() || envelopeId.slice(0, 8).toUpperCase()).replace(/^#+/, '');
  const cleaned = cleanPdfText(raw).replace(/\s+/g, '-').slice(0, 40);
  return cleaned || 'LUDY';
}

export function formatWatermarkDate(dateIso: string, locale: 'vi' | 'en' = 'vi'): string {
  const parsed = new Date(dateIso);
  const validDate = Number.isNaN(parsed.getTime()) ? new Date(0) : parsed;
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Ho_Chi_Minh',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(validDate);
  const day = parts.find((p) => p.type === 'day')?.value ?? '01';
  const month = parts.find((p) => p.type === 'month')?.value ?? '01';
  const year = parts.find((p) => p.type === 'year')?.value ?? '1970';
  return locale === 'en' ? `${year}-${month}-${day}` : `${day}/${month}/${year}`;
}

export function formatKycWatermarkText(input: {
  readonly contractRef: string;
  readonly dateIso: string;
  readonly locale?: 'vi' | 'en' | undefined;
}): string {
  const locale = input.locale ?? 'vi';
  const ref = cleanPdfText(input.contractRef.replace(/^#+/, '')).replace(/\s+/g, ' ').trim().slice(0, 40) || 'LUDY';
  const dateLabel = formatWatermarkDate(input.dateIso, locale);
  if (locale === 'en') {
    return `For contract #${ref} on Ludy only - ${dateLabel}`;
  }
  return `Chỉ dùng cho hợp đồng #${ref} trên Ludy - ${dateLabel}`;
}

export function parseJpegHeader(bytes: Uint8Array): {
  readonly width: number;
  readonly height: number;
  readonly colorSpace: 'DeviceGray' | 'DeviceRGB' | 'DeviceCMYK';
} | null {
  if (bytes.byteLength < 16 || bytes[0] !== 0xff || bytes[1] !== 0xd8) {
    return null;
  }
  let offset = 2;
  while (offset + 4 <= bytes.byteLength) {
    while (offset < bytes.byteLength && bytes[offset] === 0xff) {
      offset += 1;
    }
    if (offset >= bytes.byteLength) break;
    const marker = bytes[offset]!;
    offset += 1;

    // Standalone markers without length prefix (TEM, RST0..RST7, SOI, EOI).
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd9)) {
      if (marker === 0xd9) break;
      continue;
    }
    if (offset + 2 > bytes.byteLength) break;
    const segLen = (bytes[offset]! << 8) | bytes[offset + 1]!;
    if (segLen < 2 || offset + segLen > bytes.byteLength) break;

    // SOF0 (baseline), SOF1 (extended sequential), SOF2 (progressive).
    if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
      if (segLen < 8) return null;
      const precision = bytes[offset + 2]!;
      const height = (bytes[offset + 3]! << 8) | bytes[offset + 4]!;
      const width = (bytes[offset + 5]! << 8) | bytes[offset + 6]!;
      const components = bytes[offset + 7]!;
      if (
        precision !== 8 ||
        width < 1 ||
        height < 1 ||
        width > MAX_IMAGE_DIM ||
        height > MAX_IMAGE_DIM ||
        width * height > MAX_JPEG_PIXELS
      ) {
        return null;
      }
      const colorSpace =
        components === 1
          ? 'DeviceGray'
          : components === 3
            ? 'DeviceRGB'
            : components === 4
              ? 'DeviceCMYK'
              : null;
      if (!colorSpace) return null;
      return { width, height, colorSpace };
    }
    offset += segLen;
  }
  return null;
}

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

export function decodePngToRgb(
  bytes: Uint8Array,
  pixelBudgetOrMax: number | { remaining: number } = MAX_PNG_PIXELS,
): {
  readonly width: number;
  readonly height: number;
  readonly data: Uint8Array;
} | null {
  const maxPixels = typeof pixelBudgetOrMax === 'number' ? pixelBudgetOrMax : pixelBudgetOrMax.remaining;
  if (bytes.byteLength < 33 || maxPixels <= 0) return null;
  for (let i = 0; i < PNG_MAGIC.length; i += 1) {
    if (bytes[i] !== PNG_MAGIC[i]) return null;
  }

  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = -1;
  let interlace = -1;
  let palette: Uint8Array | null = null;
  let trns: Uint8Array | null = null;
  const idatParts: Uint8Array[] = [];
  let sawIhdr = false;
  let sawIend = false;

  while (offset + 12 <= bytes.byteLength) {
    const length =
      ((bytes[offset]! << 24) | (bytes[offset + 1]! << 16) | (bytes[offset + 2]! << 8) | bytes[offset + 3]!) >>> 0;
    const type = String.fromCharCode(bytes[offset + 4]!, bytes[offset + 5]!, bytes[offset + 6]!, bytes[offset + 7]!);
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > bytes.byteLength) return null;

    if (type === 'IHDR') {
      if (sawIhdr || length !== 13) return null;
      sawIhdr = true;
      width =
        ((bytes[dataStart]! << 24) |
          (bytes[dataStart + 1]! << 16) |
          (bytes[dataStart + 2]! << 8) |
          bytes[dataStart + 3]!) >>>
        0;
      height =
        ((bytes[dataStart + 4]! << 24) |
          (bytes[dataStart + 5]! << 16) |
          (bytes[dataStart + 6]! << 8) |
          bytes[dataStart + 7]!) >>>
        0;
      bitDepth = bytes[dataStart + 8]!;
      colorType = bytes[dataStart + 9]!;
      const compression = bytes[dataStart + 10]!;
      const filter = bytes[dataStart + 11]!;
      interlace = bytes[dataStart + 12]!;
      if (
        width < 1 ||
        height < 1 ||
        width > MAX_IMAGE_DIM ||
        height > MAX_IMAGE_DIM ||
        width * height > Math.min(MAX_PNG_PIXELS, maxPixels) ||
        compression !== 0 ||
        filter !== 0 ||
        interlace !== 0 ||
        bitDepth !== 8
      ) {
        return null;
      }
      if (colorType !== 0 && colorType !== 2 && colorType !== 3 && colorType !== 4 && colorType !== 6) {
        return null;
      }
    } else if (type === 'PLTE') {
      if (length === 0 || length % 3 !== 0) return null;
      palette = bytes.subarray(dataStart, dataEnd);
    } else if (type === 'tRNS') {
      trns = bytes.subarray(dataStart, dataEnd);
    } else if (type === 'IDAT') {
      idatParts.push(bytes.subarray(dataStart, dataEnd));
    } else if (type === 'IEND') {
      sawIend = true;
      break;
    }
    offset = dataEnd + 4;
  }

  if (!sawIhdr || !sawIend || idatParts.length === 0) return null;
  if (colorType === 3 && !palette) return null;

  // Charge the shared PNG pixel budget once IHDR validates, before inflateSync, so corrupt IDAT streams cannot bypass the cap.
  if (typeof pixelBudgetOrMax !== 'number') {
    pixelBudgetOrMax.remaining = Math.max(0, pixelBudgetOrMax.remaining - width * height);
  }

  const bpp = colorType === 0 || colorType === 3 ? 1 : colorType === 2 ? 3 : colorType === 4 ? 2 : 4;
  const rowBytes = width * bpp;
  const expectedInflated = height * (1 + rowBytes);
  if (expectedInflated > MAX_PNG_INFLATED_BYTES) return null;

  let inflated: Buffer;
  try {
    inflated = inflateSync(Buffer.concat(idatParts), { maxOutputLength: MAX_PNG_INFLATED_BYTES });
  } catch {
    return null;
  }
  if (inflated.byteLength !== expectedInflated) return null;

  const prevRow = new Uint8Array(rowBytes);
  const currRow = new Uint8Array(rowBytes);
  const rgb = new Uint8Array(width * height * 3);

  for (let y = 0; y < height; y += 1) {
    const srcOffset = y * (1 + rowBytes);
    const filterType = inflated[srcOffset]!;
    for (let x = 0; x < rowBytes; x += 1) {
      const raw = inflated[srcOffset + 1 + x]!;
      const left = x >= bpp ? currRow[x - bpp]! : 0;
      const up = prevRow[x]!;
      const upLeft = x >= bpp ? prevRow[x - bpp]! : 0;
      let val: number;
      if (filterType === 0) val = raw;
      else if (filterType === 1) val = (raw + left) & 0xff;
      else if (filterType === 2) val = (raw + up) & 0xff;
      else if (filterType === 3) val = (raw + ((left + up) >> 1)) & 0xff;
      else if (filterType === 4) val = (raw + paethPredictor(left, up, upLeft)) & 0xff;
      else return null;
      currRow[x] = val;
    }

    const dstRow = y * width * 3;
    if (colorType === 2) {
      rgb.set(currRow, dstRow);
    } else if (colorType === 6) {
      for (let x = 0; x < width; x += 1) {
        const si = x * 4;
        const di = dstRow + x * 3;
        const a = currRow[si + 3]!;
        if (a === 255) {
          rgb[di] = currRow[si]!;
          rgb[di + 1] = currRow[si + 1]!;
          rgb[di + 2] = currRow[si + 2]!;
        } else {
          const inv = 255 - a;
          rgb[di] = Math.round((currRow[si]! * a + 255 * inv) / 255);
          rgb[di + 1] = Math.round((currRow[si + 1]! * a + 255 * inv) / 255);
          rgb[di + 2] = Math.round((currRow[si + 2]! * a + 255 * inv) / 255);
        }
      }
    } else if (colorType === 0) {
      for (let x = 0; x < width; x += 1) {
        const g = currRow[x]!;
        const di = dstRow + x * 3;
        rgb[di] = g;
        rgb[di + 1] = g;
        rgb[di + 2] = g;
      }
    } else if (colorType === 4) {
      for (let x = 0; x < width; x += 1) {
        const g = currRow[x * 2]!;
        const a = currRow[x * 2 + 1]!;
        const blended = a === 255 ? g : Math.round((g * a + 255 * (255 - a)) / 255);
        const di = dstRow + x * 3;
        rgb[di] = blended;
        rgb[di + 1] = blended;
        rgb[di + 2] = blended;
      }
    } else if (colorType === 3 && palette) {
      for (let x = 0; x < width; x += 1) {
        const idx = currRow[x]!;
        const pi = idx * 3;
        if (pi + 2 >= palette.byteLength) return null;
        const r = palette[pi]!;
        const g = palette[pi + 1]!;
        const b = palette[pi + 2]!;
        const a = trns && idx < trns.byteLength ? trns[idx]! : 255;
        const di = dstRow + x * 3;
        if (a === 255) {
          rgb[di] = r;
          rgb[di + 1] = g;
          rgb[di + 2] = b;
        } else {
          const inv = 255 - a;
          rgb[di] = Math.round((r * a + 255 * inv) / 255);
          rgb[di + 1] = Math.round((g * a + 255 * inv) / 255);
          rgb[di + 2] = Math.round((b * a + 255 * inv) / 255);
        }
      }
    }
    prevRow.set(currRow);
  }

  return { width, height, data: rgb };
}

function decodeAttachmentImage(
  contentType: string,
  bytes: Uint8Array,
  pngPixelBudget: { remaining: number },
): SignPdfImageInput | null {
  if (contentType === 'image/jpeg') {
    const header = parseJpegHeader(bytes);
    if (!header) return null;
    return {
      kind: 'jpeg',
      width: header.width,
      height: header.height,
      colorSpace: header.colorSpace,
      data: bytes,
    };
  }
  if (contentType === 'image/png') {
    if (pngPixelBudget.remaining <= 0) return null;
    const decoded = decodePngToRgb(bytes, pngPixelBudget);
    if (!decoded) return null;
    return {
      kind: 'rgb',
      width: decoded.width,
      height: decoded.height,
      data: decoded.data,
    };
  }
  return null;
}

function truncateText(text: string, maxChars: number): string {
  const cleaned = cleanPdfText(text).replace(/\s+/g, ' ').trim();
  const chars = Array.from(cleaned);
  return chars.length <= maxChars ? cleaned : `${chars.slice(0, maxChars - 3).join('').trimEnd()}...`;
}

export function buildWatermarkedKycAuditPdf(input: WatermarkedKycAuditPdfInput): Uint8Array {
  const locale = input.locale ?? 'vi';
  const contractRef = normalizeKycContractRef(input.certificateCode, input.envelopeId);
  const watermarkText = formatKycWatermarkText({
    contractRef,
    dateIso: input.signingDateIso,
    locale,
  });
  const dateLabel = formatWatermarkDate(input.signingDateIso, locale);

  const fonts = signContractFonts();
  const doc = new SignPdfDocument(fonts, {
    title:
      locale === 'en'
        ? `Watermarked KYC Attachments - #${contractRef}`
        : `Hồ sơ đính kèm KYC đã đóng dấu nước - #${contractRef}`,
    author: 'Ludy eSign',
    subject: watermarkText,
  });

  const attachments = input.attachments.length > 0 ? input.attachments : [];
  if (attachments.length === 0) {
    const page = doc.addPage();
    page.text(
      42,
      SIGN_PDF_A4_HEIGHT - 64,
      locale === 'en'
        ? 'WATERMARKED KYC ATTACHMENT EVIDENCE'
        : 'HỒ SƠ ĐÍNH KÈM KYC ĐÃ ĐÓNG DẤU NƯỚC',
      { weight: 'bold', size: 13, color: [0.09, 0.14, 0.24] },
    );
    page.text(
      42,
      SIGN_PDF_A4_HEIGHT - 90,
      locale === 'en'
        ? 'No image KYC attachments were found on this contract.'
        : 'Hợp đồng này chưa có ảnh đính kèm KYC/CCCD.',
      { weight: 'regular', size: 10, color: [0.35, 0.4, 0.48] },
    );
    return doc.toBytes();
  }

  const pngPixelBudget = input.pngPixelBudget ?? { remaining: SIGN_KYC_PDF_MAX_PNG_PIXELS };
  for (let i = 0; i < attachments.length; i += 1) {
    const att = attachments[i]!;
    const page = doc.addPage();
    const marginX = 42;
    const contentW = SIGN_PDF_A4_WIDTH - marginX * 2;

    // Header band
    page.rect(marginX, SIGN_PDF_A4_HEIGHT - 80, contentW, 44, {
      fill: [0.95, 0.96, 0.99],
      stroke: [0.78, 0.82, 0.9],
      lineWidth: 0.75,
    });
    page.text(
      marginX + 12,
      SIGN_PDF_A4_HEIGHT - 55,
      locale === 'en'
        ? `WATERMARKED KYC ATTACHMENT EVIDENCE (${i + 1}/${attachments.length})`
        : `HỒ SƠ ĐÍNH KÈM KYC ĐÃ ĐÓNG DẤU NƯỚC (${i + 1}/${attachments.length})`,
      { weight: 'bold', size: 11, color: [0.09, 0.14, 0.24] },
    );
    page.text(
      marginX + 12,
      SIGN_PDF_A4_HEIGHT - 70,
      truncateText(watermarkText, 92),
      { weight: 'bold', size: 8.5, color: [0.68, 0.12, 0.16] },
    );

    // Metadata block
    let y = SIGN_PDF_A4_HEIGHT - 104;
    const metaRows: ReadonlyArray<readonly [string, string]> = [
      [
        locale === 'en' ? 'Contract:' : 'Hợp đồng:',
        `${truncateText(input.envelopeTitle, 64)} (#${contractRef})`,
      ],
      [
        locale === 'en' ? 'Date (ICT):' : 'Ngày ghi nhận:',
        dateLabel,
      ],
      [
        locale === 'en' ? 'Attachment:' : 'Tệp đính kèm:',
        `${truncateText(att.fieldLabel || att.filename, 52)} (${truncateText(att.filename, 40)})`,
      ],
      ...(att.signerName
        ? [[locale === 'en' ? 'Signer:' : 'Người ký:', truncateText(att.signerName, 64)] as const]
        : []),
      [
        'SHA-256:',
        att.sha256,
      ],
    ];

    for (const [label, value] of metaRows) {
      page.text(marginX, y, label, { weight: 'bold', size: 8.5, color: [0.24, 0.29, 0.38] });
      page.text(marginX + 86, y, value, { weight: 'regular', size: 8.5, color: [0.12, 0.15, 0.2] });
      y -= 14;
    }

    page.line(marginX, y + 4, marginX + contentW, y + 4, { color: [0.82, 0.85, 0.9], width: 0.6 });

    // Image frame + purpose-bound diagonal watermark overlay
    const frameBottom = 78;
    const frameTop = y - 10;
    const frameHeight = Math.max(240, frameTop - frameBottom);
    const frameX = marginX;
    const frameY = frameBottom;

    page.rect(frameX, frameY, contentW, frameHeight, {
      fill: [0.98, 0.98, 0.99],
      stroke: [0.76, 0.8, 0.86],
      lineWidth: 0.8,
    });

    const decoded = decodeAttachmentImage(att.contentType, att.bytes, pngPixelBudget);
    if (decoded) {
      const pad = 12;
      const availW = contentW - pad * 2;
      const availH = frameHeight - pad * 2;
      const scale = Math.min(availW / decoded.width, availH / decoded.height);
      const drawW = Math.max(1, decoded.width * scale);
      const drawH = Math.max(1, decoded.height * scale);
      const drawX = frameX + (contentW - drawW) / 2;
      const drawY = frameY + (frameHeight - drawH) / 2;

      page.image(drawX, drawY, drawW, drawH, decoded);
      page.watermarkedTextGrid(
        { x: drawX, y: drawY, width: drawW, height: drawH },
        watermarkText,
        {
          weight: 'bold',
          size: 11,
          color: [0.72, 0.08, 0.12],
          opacity: 0.36,
          angleDeg: 28,
          rows: 4,
        },
      );
    } else {
      page.text(
        frameX + 20,
        frameY + frameHeight / 2 + 8,
        locale === 'en'
          ? 'Preview unavailable for this image encoding; original SHA-256 preserved in dossier.'
          : 'Không thể dựng bản xem trước cho định dạng ảnh này; bản gốc vẫn giữ nguyên SHA-256.',
        { weight: 'regular', size: 9.5, color: [0.4, 0.44, 0.52] },
      );
      page.watermarkedTextGrid(
        { x: frameX + 4, y: frameY + 4, width: contentW - 8, height: frameHeight - 8 },
        watermarkText,
        {
          weight: 'bold',
          size: 11,
          color: [0.72, 0.08, 0.12],
          opacity: 0.32,
          angleDeg: 28,
          rows: 3,
        },
      );
    }

    // Footer reassurance note
    page.text(
      marginX,
      48,
      locale === 'en'
        ? 'Purpose-bound protection: attached ID / business license photos are automatically watermarked for this Ludy contract only.'
        : 'Bảo vệ mục đích duy nhất: ảnh CCCD/ĐKKD đính kèm được tự động đóng dấu nước chỉ dùng cho hợp đồng này trên Ludy.',
      { weight: 'regular', size: 8, color: [0.35, 0.4, 0.48] },
    );
    page.text(
      marginX,
      34,
      `Envelope ID: ${input.envelopeId}`,
      { weight: 'regular', size: 7.5, color: [0.48, 0.52, 0.6] },
    );
  }

  return doc.toBytes();
}
