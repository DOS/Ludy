// SPDX-License-Identifier: AGPL-3.0-only
// Pure Title & Department caption sanitizer and PNG canvas composer for saved member signatures (#12486).
import {
  SIGN_SIGNATURE_PNG_MAX_BYTES,
  SIGN_SIGNATURE_PNG_MAX_HEIGHT,
  SIGN_SIGNATURE_PNG_MAX_WIDTH,
} from '@ludy/kernel-contract';
import {
  SIGNATURE_CANVAS_HEIGHT,
  SIGNATURE_CANVAS_WIDTH,
  estimateDataUrlBytes,
  hasSubstantiveSignatureStrokes,
  isValidSignaturePngDataUrl,
  renderStrokesToCanvas,
  strokesToPngDataUrl,
  typedTextToPngDataUrl,
  type SignatureStroke,
} from '../../lib/sign-signature.ts';

export const SIGNATURE_CAPTION_MAX_CHARS = 80;
export const SIGNATURE_CAPTION_BAND_HEIGHT = 36;
export const SIGNATURE_CAPTION_PADDING_X = 20;
export const SIGNATURE_CAPTION_FONT_FAMILY = '"Be Vietnam Pro", system-ui, sans-serif';
export const SIGNATURE_CAPTION_MAX_FONT_PX = 15;
export const SIGNATURE_CAPTION_MIN_FONT_PX = 11;

function isDisallowedCaptionCodePoint(cp: number): boolean {
  return (
    cp <= 0x1f ||
    (cp >= 0x7f && cp <= 0x9f) ||
    cp === 0x061c ||
    (cp >= 0x200b && cp <= 0x200f) ||
    cp === 0x2028 ||
    cp === 0x2029 ||
    (cp >= 0x202a && cp <= 0x202e) ||
    (cp >= 0x2060 && cp <= 0x2069) ||
    cp === 0xfeff
  );
}

export interface SignatureCaptionLayout {
  readonly width: number;
  readonly height: number;
  readonly signatureHeight: number;
  readonly captionBandHeight: number;
  readonly hasCaption: boolean;
  readonly caption: string;
  readonly dividerY: number | null;
  readonly captionCenterY: number | null;
  readonly captionMaxWidth: number;
  readonly captionFontSizePx: number;
}

export interface CaptionCanvasContext2D {
  save: () => void;
  restore: () => void;
  beginPath: () => void;
  moveTo: (x: number, y: number) => void;
  lineTo: (x: number, y: number) => void;
  stroke: () => void;
  fillText: (text: string, x: number, y: number, maxWidth?: number) => void;
  measureText: (text: string) => { readonly width: number };
  strokeStyle: string | CanvasGradient | CanvasPattern;
  fillStyle: string | CanvasGradient | CanvasPattern;
  lineWidth: number;
  globalAlpha: number;
  font: string;
  textAlign: CanvasTextAlign;
  textBaseline: CanvasTextBaseline;
}

// Sanitizes a Title / Department caption to inline text <= 80 Unicode code points while preserving Vietnamese diacritics.
export function sanitizeSignatureCaption(raw: string): string {
  if (!raw) return '';
  let filtered = '';
  for (const ch of raw.normalize('NFC')) {
    const cp = ch.codePointAt(0) ?? 0;
    filtered += isDisallowedCaptionCodePoint(cp) ? ' ' : ch;
  }
  const normalized = filtered.replace(/\s+/g, ' ').trim();
  if (!normalized) return '';
  const codePoints = Array.from(normalized);
  if (codePoints.length <= SIGNATURE_CAPTION_MAX_CHARS) {
    return normalized;
  }
  return codePoints.slice(0, SIGNATURE_CAPTION_MAX_CHARS).join('').trim();
}

// Composes optional separate job title and department strings into a single sanitized caption <= 80 chars.
export function composeSignatureCaption(title?: string | null, department?: string | null): string {
  const cleanTitle = sanitizeSignatureCaption(title ?? '');
  const cleanDept = sanitizeSignatureCaption(department ?? '');
  if (cleanTitle && cleanDept) {
    return sanitizeSignatureCaption(`${cleanTitle} - ${cleanDept}`);
  }
  return cleanTitle || cleanDept;
}

export function computeSignatureCaptionLayout(
  options: {
    caption?: string | null | undefined;
    signatureWidth?: number | undefined;
    signatureHeight?: number | undefined;
  } = {},
): SignatureCaptionLayout {
  const rawWidth =
    typeof options.signatureWidth === 'number' && Number.isFinite(options.signatureWidth)
      ? options.signatureWidth
      : SIGNATURE_CANVAS_WIDTH;
  const rawHeight =
    typeof options.signatureHeight === 'number' && Number.isFinite(options.signatureHeight)
      ? options.signatureHeight
      : SIGNATURE_CANVAS_HEIGHT;
  const width = Math.max(1, Math.min(SIGN_SIGNATURE_PNG_MAX_WIDTH, Math.round(rawWidth)));
  const requestedSigHeight = Math.max(1, Math.min(SIGN_SIGNATURE_PNG_MAX_HEIGHT, Math.round(rawHeight)));
  const caption = sanitizeSignatureCaption(options.caption ?? '');
  const captionMaxWidth = Math.max(1, width - SIGNATURE_CAPTION_PADDING_X * 2);

  if (!caption) {
    return {
      width,
      height: requestedSigHeight,
      signatureHeight: requestedSigHeight,
      captionBandHeight: 0,
      hasCaption: false,
      caption: '',
      dividerY: null,
      captionCenterY: null,
      captionMaxWidth,
      captionFontSizePx: SIGNATURE_CAPTION_MAX_FONT_PX,
    };
  }

  const remainingHeight = Math.max(0, SIGN_SIGNATURE_PNG_MAX_HEIGHT - requestedSigHeight);
  let signatureHeight = requestedSigHeight;
  let captionBandHeight = SIGNATURE_CAPTION_BAND_HEIGHT;
  let totalHeight = requestedSigHeight + captionBandHeight;

  if (remainingHeight < captionBandHeight) {
    totalHeight = Math.min(SIGN_SIGNATURE_PNG_MAX_HEIGHT, requestedSigHeight + remainingHeight);
    captionBandHeight = Math.min(SIGNATURE_CAPTION_BAND_HEIGHT, Math.max(24, Math.round(totalHeight * 0.2)));
    signatureHeight = Math.max(40, totalHeight - captionBandHeight);
  }

  const charCount = Array.from(caption).length;
  const captionFontSizePx =
    charCount <= 36 ? SIGNATURE_CAPTION_MAX_FONT_PX : charCount <= 55 ? 13 : 12;

  return {
    width,
    height: totalHeight,
    signatureHeight,
    captionBandHeight,
    hasCaption: true,
    caption,
    dividerY: signatureHeight + 2,
    captionCenterY: signatureHeight + Math.round(captionBandHeight * 0.56),
    captionMaxWidth,
    captionFontSizePx,
  };
}

export function renderCaptionBandToContext(
  ctx: CaptionCanvasContext2D,
  layout: SignatureCaptionLayout,
  options: { fontFamily?: string | undefined } = {},
): void {
  if (!layout.hasCaption || layout.dividerY === null || layout.captionCenterY === null) return;
  const fontFamily = options.fontFamily ?? SIGNATURE_CAPTION_FONT_FAMILY;

  ctx.save();
  const dividerInset = Math.min(layout.width / 4, Math.round(SIGNATURE_CAPTION_PADDING_X * 1.5));
  ctx.strokeStyle = 'black';
  ctx.globalAlpha = 0.16;
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(dividerInset, layout.dividerY);
  ctx.lineTo(layout.width - dividerInset, layout.dividerY);
  ctx.stroke();

  ctx.fillStyle = 'black';
  ctx.globalAlpha = 0.85;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';

  let fontSize = layout.captionFontSizePx;
  while (fontSize > SIGNATURE_CAPTION_MIN_FONT_PX) {
    ctx.font = `500 ${fontSize}px ${fontFamily}`;
    if (ctx.measureText(layout.caption).width <= layout.captionMaxWidth) break;
    fontSize -= 1;
  }
  ctx.font = `500 ${fontSize}px ${fontFamily}`;
  ctx.fillText(layout.caption, layout.width / 2, layout.captionCenterY, layout.captionMaxWidth);
  ctx.restore();
}

export function encodeCanvasWithinSignatureCap(
  canvas: HTMLCanvasElement,
  maxBytes: number = SIGN_SIGNATURE_PNG_MAX_BYTES,
): string | null {
  const effectiveCap = Math.min(SIGN_SIGNATURE_PNG_MAX_BYTES, Math.max(1, Math.floor(maxBytes)));
  const initialUrl = canvas.toDataURL('image/png');
  if (isValidSignaturePngDataUrl(initialUrl) && estimateDataUrlBytes(initialUrl) <= effectiveCap) {
    return initialUrl;
  }
  if (typeof document === 'undefined') return null;

  let targetW = canvas.width;
  let targetH = canvas.height;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    targetW = Math.max(120, Math.round(targetW * 0.8));
    targetH = Math.max(60, Math.round(targetH * 0.8));
    const scaled = document.createElement('canvas');
    scaled.width = targetW;
    scaled.height = targetH;
    const ctx = scaled.getContext('2d');
    if (!ctx) return null;
    ctx.clearRect(0, 0, targetW, targetH);
    ctx.drawImage(canvas, 0, 0, targetW, targetH);
    const candidate = scaled.toDataURL('image/png');
    if (isValidSignaturePngDataUrl(candidate) && estimateDataUrlBytes(candidate) <= effectiveCap) {
      return candidate;
    }
  }
  return null;
}

export function strokesWithCaptionToPngDataUrl(
  strokes: readonly SignatureStroke[],
  caption?: string | null,
  options: { width?: number | undefined; height?: number | undefined; fontFamily?: string | undefined } = {},
): string | null {
  const cleanCaption = sanitizeSignatureCaption(caption ?? '');
  if (!cleanCaption) {
    return strokesToPngDataUrl(strokes, {
      ...(options.width !== undefined ? { width: options.width } : {}),
      ...(options.height !== undefined ? { height: options.height } : {}),
    });
  }
  if (!hasSubstantiveSignatureStrokes(strokes) || typeof document === 'undefined') return null;

  const layout = computeSignatureCaptionLayout({
    caption: cleanCaption,
    signatureWidth: options.width,
    signatureHeight: options.height,
  });

  const sigCanvas = document.createElement('canvas');
  renderStrokesToCanvas(sigCanvas, strokes, {
    width: layout.width,
    height: layout.signatureHeight,
    dpr: 1,
    lineWidth: 2.8,
  });

  const outCanvas = document.createElement('canvas');
  outCanvas.width = layout.width;
  outCanvas.height = layout.height;
  const outCtx = outCanvas.getContext('2d');
  if (!outCtx) return null;

  outCtx.clearRect(0, 0, layout.width, layout.height);
  outCtx.drawImage(sigCanvas, 0, 0, layout.width, layout.signatureHeight);
  renderCaptionBandToContext(outCtx, layout, { fontFamily: options.fontFamily });

  return encodeCanvasWithinSignatureCap(outCanvas, SIGN_SIGNATURE_PNG_MAX_BYTES);
}

export function typedTextWithCaptionToPngDataUrl(
  text: string,
  caption?: string | null,
  options: { width?: number | undefined; height?: number | undefined; fontFamily?: string | undefined } = {},
): string | null {
  const cleanCaption = sanitizeSignatureCaption(caption ?? '');
  if (!cleanCaption) {
    return typedTextToPngDataUrl(text, {
      ...(options.width !== undefined ? { width: options.width } : {}),
      ...(options.height !== undefined ? { height: options.height } : {}),
      ...(options.fontFamily !== undefined ? { fontFamily: options.fontFamily } : {}),
    });
  }
  const cleanName = text.trim();
  if (!cleanName || typeof document === 'undefined') return null;

  const layout = computeSignatureCaptionLayout({
    caption: cleanCaption,
    signatureWidth: options.width,
    signatureHeight: options.height,
  });
  const fontFamily = options.fontFamily ?? SIGNATURE_CAPTION_FONT_FAMILY;

  const outCanvas = document.createElement('canvas');
  outCanvas.width = layout.width;
  outCanvas.height = layout.height;
  const outCtx = outCanvas.getContext('2d');
  if (!outCtx) return null;

  outCtx.clearRect(0, 0, layout.width, layout.height);
  outCtx.fillStyle = 'black';
  outCtx.textBaseline = 'middle';
  outCtx.textAlign = 'center';

  let fontSize = 54;
  const maxWidth = Math.max(1, layout.width - 40);
  while (fontSize > 18) {
    outCtx.font = `italic 600 ${fontSize}px ${fontFamily}`;
    if (outCtx.measureText(cleanName).width <= maxWidth) break;
    fontSize -= 2;
  }
  outCtx.font = `italic 600 ${fontSize}px ${fontFamily}`;
  outCtx.fillText(cleanName, layout.width / 2, layout.signatureHeight / 2, maxWidth);
  renderCaptionBandToContext(outCtx, layout, { fontFamily });

  return encodeCanvasWithinSignatureCap(outCanvas, SIGN_SIGNATURE_PNG_MAX_BYTES);
}
