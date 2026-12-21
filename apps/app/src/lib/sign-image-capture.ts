// SPDX-License-Identifier: AGPL-3.0-only
// Client-side mobile camera ID photo preparation (Slice 14b, #6956):
// Downscales JPEG/PNG photos to <= 2000px longest edge and re-encodes to JPEG 0.85 via <canvas>,
// stripping EXIF/GPS metadata while keeping file sizes well under the 10 MB attachment ceiling.
import { SIGN_ATTACHMENT_MAX_BYTES } from './sign-fields.ts';

const MAX_IMAGE_EDGE_PX = 2000;
const JPEG_QUALITY_PRIMARY = 0.85;
const JPEG_QUALITY_FALLBACK = 0.7;

function isProcessableImageFile(file: Pick<File, 'type'>): boolean {
  const mime = file.type.trim().toLowerCase();
  return mime === 'image/jpeg' || mime === 'image/png';
}

function toJpegFilename(originalName: string): string {
  const trimmed = originalName.trim();
  if (!trimmed) return 'id-capture.jpg';
  const dotIdx = trimmed.lastIndexOf('.');
  const stem = dotIdx > 0 ? trimmed.slice(0, dotIdx) : trimmed;
  return `${stem}.jpg`;
}

function computeTargetDimensions(
  width: number,
  height: number,
  maxEdge: number = MAX_IMAGE_EDGE_PX,
): { width: number; height: number } {
  if (width <= 0 || height <= 0) return { width: 0, height: 0 };
  const longest = Math.max(width, height);
  if (longest <= maxEdge) {
    return { width: Math.round(width), height: Math.round(height) };
  }
  const scale = maxEdge / longest;
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  };
}

function canvasToJpegBlob(canvas: HTMLCanvasElement, quality: number): Promise<Blob | null> {
  return new Promise((resolve) => {
    if (typeof canvas.toBlob !== 'function') {
      resolve(null);
      return;
    }
    try {
      canvas.toBlob((blob) => resolve(blob), 'image/jpeg', quality);
    } catch {
      resolve(null);
    }
  });
}

function loadHtmlImage(file: File): Promise<HTMLImageElement | null> {
  if (typeof Image === 'undefined' || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') {
    return Promise.resolve(null);
  }
  return new Promise((resolve) => {
    let objectUrl: string | null = null;
    try {
      objectUrl = URL.createObjectURL(file);
    } catch {
      resolve(null);
      return;
    }
    const img = new Image();
    const cleanup = () => {
      if (objectUrl) {
        try {
          URL.revokeObjectURL(objectUrl);
        } catch {
          // Ignore revoke errors in constrained environments.
        }
        objectUrl = null;
      }
    };
    img.onload = () => {
      cleanup();
      resolve(img);
    };
    img.onerror = () => {
      cleanup();
      resolve(null);
    };
    img.src = objectUrl;
  });
}

/**
 * Prepares an attachment file captured from a mobile camera or file picker.
 * - PDFs and non-JPEG/PNG files are returned untouched.
 * - JPEG/PNG images are decoded onto an offscreen canvas (stripping EXIF/GPS metadata),
 *   downscaled to at most 2000px on the longest edge, and exported as JPEG quality 0.85.
 * - Falls back gracefully to the original file if canvas/image decoding is unavailable or fails.
 */
export async function prepareSignCaptureFile(file: File): Promise<File> {
  if (!isProcessableImageFile(file)) {
    return file;
  }
  if (typeof document === 'undefined' || typeof document.createElement !== 'function') {
    return file;
  }

  let bitmap: ImageBitmap | null = null;
  try {
    let source: CanvasImageSource | null = null;
    let srcWidth = 0;
    let srcHeight = 0;

    if (typeof createImageBitmap === 'function') {
      try {
        bitmap = await createImageBitmap(file);
        source = bitmap;
        srcWidth = bitmap.width;
        srcHeight = bitmap.height;
      } catch {
        bitmap = null;
      }
    }

    if (!source) {
      const img = await loadHtmlImage(file);
      if (!img) return file;
      source = img;
      srcWidth = img.naturalWidth || img.width;
      srcHeight = img.naturalHeight || img.height;
    }

    const target = computeTargetDimensions(srcWidth, srcHeight);
    if (target.width <= 0 || target.height <= 0) {
      return file;
    }

    const canvas = document.createElement('canvas');
    canvas.width = target.width;
    canvas.height = target.height;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      return file;
    }

    // Fill with solid white before drawing so transparent PNGs never turn dark in dark mode for OCR/Vy Vision.
    ctx.fillStyle = 'white';
    ctx.fillRect(0, 0, target.width, target.height);
    ctx.drawImage(source, 0, 0, target.width, target.height);

    let blob = await canvasToJpegBlob(canvas, JPEG_QUALITY_PRIMARY);
    if (blob && blob.size > SIGN_ATTACHMENT_MAX_BYTES) {
      const smaller = await canvasToJpegBlob(canvas, JPEG_QUALITY_FALLBACK);
      if (smaller && smaller.size > 0) {
        blob = smaller;
      }
    }

    if (!blob || blob.size === 0) {
      return file;
    }

    return new File([blob], toJpegFilename(file.name), {
      type: 'image/jpeg',
      lastModified: Date.now(),
    });
  } catch {
    return file;
  } finally {
    if (bitmap && typeof bitmap.close === 'function') {
      try {
        bitmap.close();
      } catch {
        // Ignore close errors.
      }
    }
  }
}

export const SIGN_INLINE_IMAGE_MAX_BYTES = 500 * 1024;
const INLINE_IMAGE_MAX_EDGES = [1200, 960, 760, 580, 420] as const;

function base64DecodedBytes(dataUrl: string): number {
  const prefix = 'data:image/png;base64,';
  if (!dataUrl.startsWith(prefix)) return Number.POSITIVE_INFINITY;
  const b64 = dataUrl.slice(prefix.length);
  const padding = b64.endsWith('==') ? 2 : b64.endsWith('=') ? 1 : 0;
  return Math.max(0, Math.floor((b64.length * 3) / 4) - padding);
}

/**
 * Prepares an inline PDF canvas image field photo:
 * - Decodes JPEG/PNG via offscreen canvas (stripping EXIF/GPS metadata).
 * - Iteratively downscales until the encoded PNG is <= 500 KB.
 * - Returns null if the file is not a valid image or cannot fit within 500 KB.
 */
export async function prepareSignInlineImagePngDataUrl(
  file: File,
): Promise<{ readonly dataUrl: string; readonly byteLength: number; readonly width: number; readonly height: number } | null> {
  if (!isProcessableImageFile(file)) return null;
  if (typeof document === 'undefined' || typeof document.createElement !== 'function') return null;

  let bitmap: ImageBitmap | null = null;
  try {
    let source: CanvasImageSource | null = null;
    let srcWidth = 0;
    let srcHeight = 0;

    if (typeof createImageBitmap === 'function') {
      try {
        bitmap = await createImageBitmap(file);
        source = bitmap;
        srcWidth = bitmap.width;
        srcHeight = bitmap.height;
      } catch {
        bitmap = null;
      }
    }

    if (!source) {
      const img = await loadHtmlImage(file);
      if (!img) return null;
      source = img;
      srcWidth = img.naturalWidth || img.width;
      srcHeight = img.naturalHeight || img.height;
    }

    if (srcWidth <= 0 || srcHeight <= 0) return null;

    for (const maxEdge of INLINE_IMAGE_MAX_EDGES) {
      const target = computeTargetDimensions(srcWidth, srcHeight, maxEdge);
      if (target.width <= 0 || target.height <= 0) continue;
      const canvas = document.createElement('canvas');
      canvas.width = target.width;
      canvas.height = target.height;
      const ctx = canvas.getContext('2d');
      if (!ctx) return null;
      ctx.fillStyle = 'white';
      ctx.fillRect(0, 0, target.width, target.height);
      ctx.drawImage(source, 0, 0, target.width, target.height);
      const dataUrl = canvas.toDataURL('image/png');
      const byteLength = base64DecodedBytes(dataUrl);
      if (byteLength >= 45 && byteLength <= SIGN_INLINE_IMAGE_MAX_BYTES) {
        return { dataUrl, byteLength, width: target.width, height: target.height };
      }
    }
    return null;
  } catch {
    return null;
  } finally {
    if (bitmap && typeof bitmap.close === 'function') {
      try {
        bitmap.close();
      } catch {
        // Ignore close errors.
      }
    }
  }
}
