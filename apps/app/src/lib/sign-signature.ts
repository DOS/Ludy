// SPDX-License-Identifier: AGPL-3.0-only
// Client-side PNG signature generation for Draw (smoothed strokes) and Type (Be Vietnam Pro) tabs (#3325).
import { SIGN_SIGNATURE_PNG_MAX_HEIGHT, SIGN_SIGNATURE_PNG_MAX_WIDTH } from '@ludy/kernel-contract';

export interface SignaturePoint {
  readonly x: number;
  readonly y: number;
}

export type SignatureStroke = readonly SignaturePoint[];

export const SIGNATURE_CANVAS_WIDTH = 480;
export const SIGNATURE_CANVAS_HEIGHT = 180;
export const SIGNATURE_MAX_BYTES = 256 * 1024;
export const SIGNATURE_PNG_DATA_URL_PATTERN = /^data:image\/png;base64,[A-Za-z0-9+/]+={0,2}$/;

export function estimateDataUrlBytes(dataUrl: string): number {
  const comma = dataUrl.indexOf(',');
  if (comma === -1) return 0;
  const b64 = dataUrl.slice(comma + 1);
  let padding = 0;
  if (b64.endsWith('==')) padding = 2;
  else if (b64.endsWith('=')) padding = 1;
  return Math.max(0, Math.floor((b64.length * 3) / 4) - padding);
}

export function isValidSignaturePngDataUrl(value: string): boolean {
  if (!SIGNATURE_PNG_DATA_URL_PATTERN.test(value)) return false;
  const bytes = estimateDataUrlBytes(value);
  return bytes > 0 && bytes <= SIGNATURE_MAX_BYTES;
}

export function hasSubstantiveSignatureStrokes(strokes: readonly SignatureStroke[]): boolean {
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  let pointCount = 0;
  for (const stroke of strokes) {
    for (const pt of stroke) {
      pointCount += 1;
      if (pt.x < minX) minX = pt.x;
      if (pt.x > maxX) maxX = pt.x;
      if (pt.y < minY) minY = pt.y;
      if (pt.y > maxY) maxY = pt.y;
    }
  }
  if (pointCount < 2) return false;
  return Math.hypot(maxX - minX, maxY - minY) >= 4;
}

// Smooths freehand pointer points with quadratic midpoint segments onto a canvas.
export function renderStrokesToCanvas(
  canvas: HTMLCanvasElement,
  strokes: readonly SignatureStroke[],
  options: { width?: number; height?: number; dpr?: number; lineWidth?: number } = {},
): void {
  const width = options.width ?? SIGNATURE_CANVAS_WIDTH;
  const height = options.height ?? SIGNATURE_CANVAS_HEIGHT;
  const dpr = options.dpr ?? 1;
  const targetWidth = Math.max(1, Math.round(width * dpr));
  const targetHeight = Math.max(1, Math.round(height * dpr));
  if (canvas.width !== targetWidth || canvas.height !== targetHeight) {
    canvas.width = targetWidth;
    canvas.height = targetHeight;
  }
  const ctx = canvas.getContext('2d');
  if (!ctx) return;

  ctx.save();
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, width, height);
  // Signature stamps onto white PDF sheets, so ink must always remain dark regardless of UI theme.
  ctx.strokeStyle = 'black';
  ctx.fillStyle = 'black';
  ctx.lineWidth = options.lineWidth ?? 2.6;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';

  for (const stroke of strokes) {
    if (stroke.length === 0) continue;
    if (stroke.length === 1) {
      const pt = stroke[0]!;
      ctx.beginPath();
      ctx.arc(pt.x, pt.y, ctx.lineWidth / 2, 0, Math.PI * 2);
      ctx.fill();
      continue;
    }
    ctx.beginPath();
    ctx.moveTo(stroke[0]!.x, stroke[0]!.y);
    for (let i = 1; i < stroke.length - 1; i += 1) {
      const current = stroke[i]!;
      const next = stroke[i + 1]!;
      const midX = (current.x + next.x) / 2;
      const midY = (current.y + next.y) / 2;
      ctx.quadraticCurveTo(current.x, current.y, midX, midY);
    }
    const last = stroke[stroke.length - 1]!;
    ctx.lineTo(last.x, last.y);
    ctx.stroke();
  }
  ctx.restore();
}

export function strokesToPngDataUrl(
  strokes: readonly SignatureStroke[],
  options: { width?: number; height?: number } = {},
): string | null {
  if (!hasSubstantiveSignatureStrokes(strokes) || typeof document === 'undefined') return null;
  const canvas = document.createElement('canvas');
  renderStrokesToCanvas(canvas, strokes, {
    width: options.width ?? SIGNATURE_CANVAS_WIDTH,
    height: options.height ?? SIGNATURE_CANVAS_HEIGHT,
    dpr: 1,
    lineWidth: 2.8,
  });
  const url = canvas.toDataURL('image/png');
  return isValidSignaturePngDataUrl(url) ? url : null;
}

export function typedTextToPngDataUrl(
  text: string,
  options: { width?: number; height?: number; fontFamily?: string } = {},
): string | null {
  const clean = text.trim();
  if (!clean || typeof document === 'undefined') return null;
  const width = options.width ?? SIGNATURE_CANVAS_WIDTH;
  const height = options.height ?? SIGNATURE_CANVAS_HEIGHT;
  const fontFamily = options.fontFamily ?? '"Be Vietnam Pro", system-ui, sans-serif';

  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;

  ctx.clearRect(0, 0, width, height);
  ctx.fillStyle = 'black';
  ctx.textBaseline = 'middle';
  ctx.textAlign = 'center';

  let fontSize = 54;
  const maxWidth = width - 40;
  while (fontSize > 18) {
    ctx.font = `italic 600 ${fontSize}px ${fontFamily}`;
    if (ctx.measureText(clean).width <= maxWidth) break;
    fontSize -= 2;
  }

  ctx.fillText(clean, width / 2, height / 2, maxWidth);
  const url = canvas.toDataURL('image/png');
  return isValidSignaturePngDataUrl(url) ? url : null;
}

export function rawBase64ToPngDataUrl(rawOrDataUrl: string): string {
  const trimmed = rawOrDataUrl.trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('data:image/png;base64,')) return trimmed;
  return `data:image/png;base64,${trimmed}`;
}

export function stripPngDataUrlPrefix(rawOrDataUrl: string): string {
  const trimmed = rawOrDataUrl.trim();
  return trimmed.startsWith('data:image/png;base64,')
    ? trimmed.slice('data:image/png;base64,'.length)
    : trimmed;
}

export const STAMP_CANVAS_WIDTH = 360;
export const STAMP_CANVAS_HEIGHT = 220;

// Generates a crisp transparent-background red corporate or title stamp PNG on canvas (#3817, <= 256 KB, zero SVG/XSS).
export function stampTextToPngDataUrl(
  primaryText: string,
  options: {
    subtitle?: string;
    stampKind?: 'company' | 'title' | 'custom';
    width?: number;
    height?: number;
    fontFamily?: string;
  } = {},
): string | null {
  const title = primaryText.trim();
  if (!title || typeof document === 'undefined') return null;
  const subtitle = (options.subtitle ?? '').trim();
  const stampKind = options.stampKind ?? 'company';
  const width = options.width ?? STAMP_CANVAS_WIDTH;
  const height = options.height ?? STAMP_CANVAS_HEIGHT;
  const fontFamily = options.fontFamily ?? '"Be Vietnam Pro", system-ui, sans-serif';

  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;

  ctx.clearRect(0, 0, width, height);
  // Corporate and title stamps render in vermilion/crimson seal ink onto white PDF sheets.
  ctx.strokeStyle = 'crimson';
  ctx.fillStyle = 'crimson';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';

  if (stampKind === 'company') {
    const cx = width / 2;
    const cy = height / 2;
    const outerRx = Math.min(width / 2 - 12, 152);
    const outerRy = Math.min(height / 2 - 12, 92);

    ctx.lineWidth = 4;
    ctx.beginPath();
    ctx.ellipse(cx, cy, outerRx, outerRy, 0, 0, Math.PI * 2);
    ctx.stroke();

    ctx.lineWidth = 1.6;
    ctx.beginPath();
    ctx.ellipse(cx, cy, outerRx - 7, outerRy - 7, 0, 0, Math.PI * 2);
    ctx.stroke();

    const maxInnerW = (outerRx - 20) * 2;
    let titleSize = 22;
    while (titleSize > 12) {
      ctx.font = `700 ${titleSize}px ${fontFamily}`;
      if (ctx.measureText(title.toUpperCase()).width <= maxInnerW) break;
      titleSize -= 1;
    }
    ctx.fillText(title.toUpperCase(), cx, subtitle ? cy - 12 : cy, maxInnerW);

    if (subtitle) {
      ctx.font = `600 13px ${fontFamily}`;
      ctx.fillText(subtitle.toUpperCase(), cx, cy + 16, maxInnerW);
    }
  } else {
    const padX = 16;
    const padY = 34;
    const boxW = width - padX * 2;
    const boxH = height - padY * 2;

    ctx.lineWidth = 3.5;
    ctx.strokeRect(padX, padY, boxW, boxH);
    ctx.lineWidth = 1.4;
    ctx.strokeRect(padX + 6, padY + 6, boxW - 12, boxH - 12);

    const maxInnerW = boxW - 28;
    let titleSize = 24;
    while (titleSize > 13) {
      ctx.font = `700 ${titleSize}px ${fontFamily}`;
      if (ctx.measureText(title.toUpperCase()).width <= maxInnerW) break;
      titleSize -= 1;
    }
    ctx.fillText(title.toUpperCase(), width / 2, subtitle ? height / 2 - 12 : height / 2, maxInnerW);

    if (subtitle) {
      ctx.font = `600 14px ${fontFamily}`;
      ctx.fillText(subtitle, width / 2, height / 2 + 18, maxInnerW);
    }
  }

  const url = canvas.toDataURL('image/png');
  return isValidSignaturePngDataUrl(url) ? url : null;
}

export function parsePngDimensions(bytes: Uint8Array): { width: number; height: number } | null {
  if (
    bytes.byteLength < 45 ||
    bytes.byteLength > SIGNATURE_MAX_BYTES ||
    bytes[0] !== 0x89 ||
    bytes[1] !== 0x50 ||
    bytes[2] !== 0x4e ||
    bytes[3] !== 0x47 ||
    bytes[4] !== 0x0d ||
    bytes[5] !== 0x0a ||
    bytes[6] !== 0x1a ||
    bytes[7] !== 0x0a
  ) {
    return null;
  }
  const ihdrLen =
    (((bytes[8] ?? 0) << 24) | ((bytes[9] ?? 0) << 16) | ((bytes[10] ?? 0) << 8) | (bytes[11] ?? 0)) >>> 0;
  if (
    ihdrLen !== 13 ||
    bytes[12] !== 0x49 ||
    bytes[13] !== 0x48 ||
    bytes[14] !== 0x44 ||
    bytes[15] !== 0x52
  ) {
    return null;
  }
  const width =
    (((bytes[16] ?? 0) << 24) | ((bytes[17] ?? 0) << 16) | ((bytes[18] ?? 0) << 8) | (bytes[19] ?? 0)) >>> 0;
  const height =
    (((bytes[20] ?? 0) << 24) | ((bytes[21] ?? 0) << 16) | ((bytes[22] ?? 0) << 8) | (bytes[23] ?? 0)) >>> 0;
  if (
    width < 1 ||
    height < 1 ||
    width > SIGN_SIGNATURE_PNG_MAX_WIDTH ||
    height > SIGN_SIGNATURE_PNG_MAX_HEIGHT
  ) {
    return null;
  }
  return { width, height };
}

export const SIGNATURE_UPLOAD_MAX_INPUT_BYTES = 12 * 1024 * 1024;
export const SIGNATURE_PHOTO_ACCEPT = 'image/png,image/jpeg,.png,.jpg,.jpeg';

export interface SignatureImageMetrics {
  readonly widthPx: number;
  readonly heightPx: number;
  readonly byteLength: number;
  readonly transparentRatio: number;
  readonly inkCoverageRatio: number;
  readonly averageInkContrast: number;
  readonly redInkRatio: number;
  readonly minMarginRatio: number;
  readonly clippedEdges: boolean;
}

export interface CleanSignatureRgbaOptions {
  readonly mode?: 'signature' | 'stamp';
  readonly removeBackground?: boolean;
  readonly threshold?: number;
  readonly softness?: number;
}

export interface CleanSignatureRgbaResult {
  readonly rgba: Uint8ClampedArray;
  readonly width: number;
  readonly height: number;
  readonly cropBox: {
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
  };
  readonly clippedEdges: boolean;
}

export interface CleanedSignatureUploadResult {
  readonly pngDataUrl: string;
  readonly widthPx: number;
  readonly heightPx: number;
  readonly byteLength: number;
  readonly metrics: SignatureImageMetrics;
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, value));
}

function roundRatio(value: number): number {
  return Number(clamp01(value).toFixed(4));
}

export function isSupportedSignaturePhotoFile(file: Pick<File, 'type' | 'name' | 'size'>): boolean {
  if (file.size <= 0 || file.size > SIGNATURE_UPLOAD_MAX_INPUT_BYTES) return false;
  const type = file.type.trim().toLowerCase();
  if (type === 'image/png' || type === 'image/jpeg' || type === 'image/jpg') return true;
  if (!type) {
    const name = file.name.trim().toLowerCase();
    return name.endsWith('.png') || name.endsWith('.jpg') || name.endsWith('.jpeg');
  }
  return false;
}

// Pure RGBA pixel cleanup: removes white/paper background to transparent alpha, boosts faint ink readability,
// and computes a tight bounding box of remaining ink pixels for auto-trimming (#7784).
export function cleanSignatureOrStampRgba(
  inputRgba: Uint8ClampedArray,
  width: number,
  height: number,
  options: CleanSignatureRgbaOptions = {},
): CleanSignatureRgbaResult {
  const safeW = Math.max(1, Math.floor(width));
  const safeH = Math.max(1, Math.floor(height));
  const mode = options.mode ?? 'signature';
  const removeBackground = options.removeBackground ?? true;
  const threshold = options.threshold ?? (mode === 'stamp' ? 218 : 222);
  const softness = Math.max(1, options.softness ?? 28);
  const chromaCutoff = mode === 'stamp' ? 34 : 28;
  const featherChromaCutoff = chromaCutoff + 10;

  const out = new Uint8ClampedArray(inputRgba.length);
  let minX = safeW;
  let minY = safeH;
  let maxX = -1;
  let maxY = -1;

  for (let y = 0; y < safeH; y += 1) {
    for (let x = 0; x < safeW; x += 1) {
      const idx = (y * safeW + x) * 4;
      const r = inputRgba[idx] ?? 0;
      const g = inputRgba[idx + 1] ?? 0;
      const b = inputRgba[idx + 2] ?? 0;
      const a = inputRgba[idx + 3] ?? 0;

      if (a === 0) {
        out[idx] = 0;
        out[idx + 1] = 0;
        out[idx + 2] = 0;
        out[idx + 3] = 0;
        continue;
      }

      const lum = 0.299 * r + 0.587 * g + 0.114 * b;
      const maxC = Math.max(r, g, b);
      const minC = Math.min(r, g, b);
      const chroma = maxC - minC;

      let nextR = r;
      let nextG = g;
      let nextB = b;
      let nextA = a;

      if (removeBackground) {
        if (lum >= threshold && chroma < chromaCutoff) {
          nextA = 0;
        } else if (lum >= threshold - softness && chroma < featherChromaCutoff) {
          const factor = clamp01((threshold - lum) / softness);
          nextA = Math.round(a * factor);
        }

        if (nextA > 16) {
          if (mode === 'stamp') {
            // Preserve crimson/vermilion seal saturation while deepening washed-out paper scans slightly.
            const redDominance = r - Math.max(g, b);
            if (redDominance >= 20) {
              nextR = Math.min(255, Math.round(r * 1.04));
              nextG = Math.max(0, Math.round(g * 0.86));
              nextB = Math.max(0, Math.round(b * 0.86));
            }
          } else {
            // Slightly deepen handwritten ink strokes so light ballpoint photos stay crisp on PDFs.
            nextR = Math.max(0, Math.round(r * 0.88));
            nextG = Math.max(0, Math.round(g * 0.88));
            nextB = Math.max(0, Math.round(b * 0.88));
          }
        }
      }

      out[idx] = nextR;
      out[idx + 1] = nextG;
      out[idx + 2] = nextB;
      out[idx + 3] = nextA;

      if (nextA > 16) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }

  if (maxX < minX || maxY < minY) {
    return {
      rgba: out,
      width: safeW,
      height: safeH,
      cropBox: { x: 0, y: 0, width: safeW, height: safeH },
      clippedEdges: false,
    };
  }

  const clippedEdges = minX <= 1 || minY <= 1 || maxX >= safeW - 2 || maxY >= safeH - 2;
  return {
    rgba: out,
    width: safeW,
    height: safeH,
    cropBox: {
      x: minX,
      y: minY,
      width: maxX - minX + 1,
      height: maxY - minY + 1,
    },
    clippedEdges,
  };
}

export function computeSignatureImageMetrics(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  byteLength: number,
  clippedEdgesOverride?: boolean,
): SignatureImageMetrics {
  const safeW = Math.max(1, Math.floor(width));
  const safeH = Math.max(1, Math.floor(height));
  const totalPixels = safeW * safeH;
  let transparentPixels = 0;
  let inkPixels = 0;
  let contrastSum = 0;
  let redInkPixels = 0;
  let minX = safeW;
  let minY = safeH;
  let maxX = -1;
  let maxY = -1;

  for (let y = 0; y < safeH; y += 1) {
    for (let x = 0; x < safeW; x += 1) {
      const idx = (y * safeW + x) * 4;
      const r = rgba[idx] ?? 0;
      const g = rgba[idx + 1] ?? 0;
      const b = rgba[idx + 2] ?? 0;
      const a = rgba[idx + 3] ?? 0;

      if (a < 16) {
        transparentPixels += 1;
        continue;
      }

      inkPixels += 1;
      const lum = 0.299 * r + 0.587 * g + 0.114 * b;
      contrastSum += (255 - lum) / 255;

      if (r >= 115 && r - Math.max(g, b) >= 32) {
        redInkPixels += 1;
      }

      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
  }

  const hasInk = inkPixels > 0 && maxX >= minX && maxY >= minY;
  const minMarginRatio = hasInk
    ? Math.min(minX / safeW, minY / safeH, (safeW - 1 - maxX) / safeW, (safeH - 1 - maxY) / safeH)
    : 0;
  const detectedClip = hasInk && (minX <= 1 || minY <= 1 || maxX >= safeW - 2 || maxY >= safeH - 2);

  return {
    widthPx: safeW,
    heightPx: safeH,
    byteLength: Math.max(0, Math.floor(byteLength)),
    transparentRatio: roundRatio(transparentPixels / totalPixels),
    inkCoverageRatio: roundRatio(inkPixels / totalPixels),
    averageInkContrast: inkPixels > 0 ? roundRatio(contrastSum / inkPixels) : 0,
    redInkRatio: inkPixels > 0 ? roundRatio(redInkPixels / inkPixels) : 0,
    minMarginRatio: roundRatio(minMarginRatio),
    clippedEdges: clippedEdgesOverride ?? detectedClip,
  };
}

export function computeScaledTargetDimensions(
  cropWidth: number,
  cropHeight: number,
  options: { maxWidth?: number; maxHeight?: number; paddingRatio?: number } = {},
): { width: number; height: number; padX: number; padY: number; drawWidth: number; drawHeight: number } {
  const safeW = Math.max(1, Math.round(cropWidth));
  const safeH = Math.max(1, Math.round(cropHeight));
  const maxWidth = Math.min(SIGN_SIGNATURE_PNG_MAX_WIDTH, options.maxWidth ?? 960);
  const maxHeight = Math.min(SIGN_SIGNATURE_PNG_MAX_HEIGHT, options.maxHeight ?? 480);
  const paddingRatio = options.paddingRatio ?? 0.06;

  const rawPad = Math.max(8, Math.round(Math.max(safeW, safeH) * paddingRatio));
  const paddedW = safeW + rawPad * 2;
  const paddedH = safeH + rawPad * 2;
  const scale = Math.min(1, maxWidth / paddedW, maxHeight / paddedH);

  const drawWidth = Math.max(1, Math.round(safeW * scale));
  const drawHeight = Math.max(1, Math.round(safeH * scale));
  const padX = Math.max(4, Math.round(rawPad * scale));
  const padY = Math.max(4, Math.round(rawPad * scale));

  return {
    width: Math.min(SIGN_SIGNATURE_PNG_MAX_WIDTH, drawWidth + padX * 2),
    height: Math.min(SIGN_SIGNATURE_PNG_MAX_HEIGHT, drawHeight + padY * 2),
    padX,
    padY,
    drawWidth,
    drawHeight,
  };
}

async function decodeImageSourceFromBlob(
  blob: Blob,
): Promise<{ source: CanvasImageSource; width: number; height: number; dispose: () => void }> {
  if (typeof createImageBitmap === 'function') {
    const bitmap = await createImageBitmap(blob);
    return {
      source: bitmap,
      width: bitmap.width,
      height: bitmap.height,
      dispose: () => bitmap.close(),
    };
  }
  if (typeof Image === 'undefined' || typeof URL === 'undefined') {
    throw new Error('SIGN_INVALID_SIGNATURE_PNG');
  }
  const objectUrl = URL.createObjectURL(blob);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('SIGN_INVALID_SIGNATURE_PNG'));
      el.src = objectUrl;
    });
    return {
      source: img,
      width: img.naturalWidth || img.width,
      height: img.naturalHeight || img.height,
      dispose: () => URL.revokeObjectURL(objectUrl),
    };
  } catch (err) {
    URL.revokeObjectURL(objectUrl);
    throw err;
  }
}

// Accepts a JPG/PNG photo of a handwritten signature or company stamp, strips EXIF via canvas redraw,
// removes white/paper background to transparent alpha, trims & pads cleanly, and encodes a valid PNG <= 256 KB (#7784).
export async function cleanupSignatureOrStampImageFile(
  file: File,
  options: CleanSignatureRgbaOptions = {},
): Promise<CleanedSignatureUploadResult> {
  if (!isSupportedSignaturePhotoFile(file) || typeof document === 'undefined') {
    throw new Error('SIGN_INVALID_SIGNATURE_PNG');
  }

  const decoded = await decodeImageSourceFromBlob(file);
  try {
    const srcW = Math.max(1, Math.min(SIGN_SIGNATURE_PNG_MAX_WIDTH, decoded.width));
    const srcH = Math.max(1, Math.min(SIGN_SIGNATURE_PNG_MAX_HEIGHT, decoded.height));
    const srcScale = Math.min(1, SIGN_SIGNATURE_PNG_MAX_WIDTH / decoded.width, SIGN_SIGNATURE_PNG_MAX_HEIGHT / decoded.height);
    const workW = Math.max(1, Math.round(decoded.width * srcScale));
    const workH = Math.max(1, Math.round(decoded.height * srcScale));

    const workCanvas = document.createElement('canvas');
    workCanvas.width = Math.min(srcW, workW);
    workCanvas.height = Math.min(srcH, workH);
    const workCtx = workCanvas.getContext('2d', { willReadFrequently: true });
    if (!workCtx) {
      throw new Error('SIGN_INVALID_SIGNATURE_PNG');
    }

    // Drawing onto a fresh canvas strips all EXIF metadata, GPS coordinates, and camera tags.
    workCtx.clearRect(0, 0, workCanvas.width, workCanvas.height);
    workCtx.drawImage(decoded.source, 0, 0, workCanvas.width, workCanvas.height);

    const rawImageData = workCtx.getImageData(0, 0, workCanvas.width, workCanvas.height);
    const cleaned = cleanSignatureOrStampRgba(rawImageData.data, workCanvas.width, workCanvas.height, options);
    const cleanedData = new ImageData(
      new Uint8ClampedArray(cleaned.rgba),
      workCanvas.width,
      workCanvas.height,
    );
    workCtx.putImageData(cleanedData, 0, 0);

    const target = computeScaledTargetDimensions(cleaned.cropBox.width, cleaned.cropBox.height, {
      maxWidth: options.mode === 'stamp' ? 720 : 960,
      maxHeight: options.mode === 'stamp' ? 720 : 480,
    });

    let currentW = target.width;
    let currentH = target.height;
    let currentPadX = target.padX;
    let currentPadY = target.padY;
    let currentDrawW = target.drawWidth;
    let currentDrawH = target.drawHeight;

    const outCanvas = document.createElement('canvas');
    const outCtx = outCanvas.getContext('2d', { willReadFrequently: true });
    if (!outCtx) {
      throw new Error('SIGN_INVALID_SIGNATURE_PNG');
    }

    let finalDataUrl = '';
    let finalBytes = 0;

    for (let attempt = 0; attempt < 6; attempt += 1) {
      outCanvas.width = currentW;
      outCanvas.height = currentH;
      outCtx.clearRect(0, 0, currentW, currentH);
      outCtx.drawImage(
        workCanvas,
        cleaned.cropBox.x,
        cleaned.cropBox.y,
        cleaned.cropBox.width,
        cleaned.cropBox.height,
        currentPadX,
        currentPadY,
        currentDrawW,
        currentDrawH,
      );

      const candidate = outCanvas.toDataURL('image/png');
      const bytes = estimateDataUrlBytes(candidate);
      if (isValidSignaturePngDataUrl(candidate)) {
        finalDataUrl = candidate;
        finalBytes = bytes;
        break;
      }

      // Shrink dimensions proportionally to fit comfortably under 256 KB.
      currentW = Math.max(64, Math.round(currentW * 0.78));
      currentH = Math.max(48, Math.round(currentH * 0.78));
      currentPadX = Math.max(2, Math.round(currentPadX * 0.78));
      currentPadY = Math.max(2, Math.round(currentPadY * 0.78));
      currentDrawW = Math.max(1, currentW - currentPadX * 2);
      currentDrawH = Math.max(1, currentH - currentPadY * 2);
    }

    if (!finalDataUrl) {
      throw new Error('SIGN_INVALID_SIGNATURE_PNG');
    }

    const finalImageData = outCtx.getImageData(0, 0, outCanvas.width, outCanvas.height);
    const metrics = computeSignatureImageMetrics(
      finalImageData.data,
      outCanvas.width,
      outCanvas.height,
      finalBytes,
      cleaned.clippedEdges,
    );

    return {
      pngDataUrl: finalDataUrl,
      widthPx: outCanvas.width,
      heightPx: outCanvas.height,
      byteLength: finalBytes,
      metrics,
    };
  } finally {
    decoded.dispose();
  }
}

export async function inspectPngDataUrlMetrics(pngDataUrl: string): Promise<SignatureImageMetrics | null> {
  if (!isValidSignaturePngDataUrl(pngDataUrl) || typeof document === 'undefined' || typeof Image === 'undefined') {
    return null;
  }
  const bytes = estimateDataUrlBytes(pngDataUrl);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('SIGN_INVALID_SIGNATURE_PNG'));
      el.src = pngDataUrl;
    });
    const width = Math.max(1, Math.min(SIGN_SIGNATURE_PNG_MAX_WIDTH, img.naturalWidth || img.width));
    const height = Math.max(1, Math.min(SIGN_SIGNATURE_PNG_MAX_HEIGHT, img.naturalHeight || img.height));
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) return null;
    ctx.clearRect(0, 0, width, height);
    ctx.drawImage(img, 0, 0, width, height);
    const imageData = ctx.getImageData(0, 0, width, height);
    return computeSignatureImageMetrics(imageData.data, width, height, bytes);
  } catch {
    return null;
  }
}

export async function readPngFileAsDataUrl(file: File): Promise<string> {
  if (file.type !== 'image/png') {
    throw new Error('SIGN_INVALID_SIGNATURE_PNG');
  }
  if (file.size <= 0 || file.size > SIGNATURE_MAX_BYTES) {
    throw new Error('SIGN_INVALID_SIGNATURE_PNG');
  }
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (!parsePngDimensions(bytes)) {
    throw new Error('SIGN_INVALID_SIGNATURE_PNG');
  }
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  const dataUrl = `data:image/png;base64,${btoa(binary)}`;
  if (!isValidSignaturePngDataUrl(dataUrl)) {
    throw new Error('SIGN_INVALID_SIGNATURE_PNG');
  }
  return dataUrl;
}
