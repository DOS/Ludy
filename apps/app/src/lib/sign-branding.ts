// SPDX-License-Identifier: AGPL-3.0-only
// Browser helpers for eSign custom org branding (#6411): raster logo resizing (<= 256 px, <= 64 KB, SVG rejected),
// strict public branding sanitization, and safe CSS custom property binding (--sign-brand-accent).
import type { CSSProperties } from 'react';
import {
  SIGN_BRAND_ACCENT_PRESETS,
  SIGN_BRAND_DEFAULT_ACCENT,
  SIGN_BRAND_LOGO_MAX_BYTES,
  SIGN_BRAND_LOGO_MAX_SIDE,
  SIGN_BRAND_MIN_CONTRAST_ON_WHITE,
  isAccessibleSignBrandAccent,
  isValidSignBrandHex,
  isValidSignBrandLogoDataUrl,
  normalizeSignBrandHex,
  sanitizeSignPublicBranding,
  signBrandContrastRatioOnWhite,
  type SignPublicBranding,
} from '@ludy/kernel-contract';
import { ClientError } from './errors.ts';

export {
  SIGN_BRAND_ACCENT_PRESETS,
  SIGN_BRAND_DEFAULT_ACCENT,
  SIGN_BRAND_LOGO_MAX_BYTES,
  SIGN_BRAND_LOGO_MAX_SIDE,
  SIGN_BRAND_MIN_CONTRAST_ON_WHITE,
  isAccessibleSignBrandAccent,
  isValidSignBrandHex,
  isValidSignBrandLogoDataUrl,
  normalizeSignBrandHex,
  sanitizeSignPublicBranding,
  signBrandContrastRatioOnWhite,
  type SignPublicBranding,
};

export const SIGN_BRAND_LOGO_ACCEPT_TYPES = ['image/png', 'image/jpeg', 'image/webp'] as const;
export type SignBrandLogoAcceptType = (typeof SIGN_BRAND_LOGO_ACCEPT_TYPES)[number];

export function scaleSignLogoDimensions(
  width: number,
  height: number,
  maxSide = SIGN_BRAND_LOGO_MAX_SIDE,
): { width: number; height: number } {
  const safeWidth = Number.isFinite(width) && width > 0 ? width : 1;
  const safeHeight = Number.isFinite(height) && height > 0 ? height : 1;
  const longest = Math.max(safeWidth, safeHeight, 1);
  const scale = Math.min(1, maxSide / longest);
  return {
    width: Math.max(1, Math.round(safeWidth * scale)),
    height: Math.max(1, Math.round(safeHeight * scale)),
  };
}

export function validateSignLogoFileType(file: {
  type?: string | null;
  name?: string | null;
}): { ok: true; mime: SignBrandLogoAcceptType } | { ok: false; reason: 'svg' | 'type' } {
  const mime = (file.type ?? '').trim().toLowerCase();
  const name = (file.name ?? '').trim().toLowerCase();
  if (mime === 'image/svg+xml' || name.endsWith('.svg') || name.endsWith('.svgz')) {
    return { ok: false, reason: 'svg' };
  }
  if (mime === 'image/png' || mime === 'image/jpeg' || mime === 'image/webp') {
    return { ok: true, mime };
  }
  if (!mime) {
    if (name.endsWith('.png')) return { ok: true, mime: 'image/png' };
    if (name.endsWith('.jpg') || name.endsWith('.jpeg')) return { ok: true, mime: 'image/jpeg' };
    if (name.endsWith('.webp')) return { ok: true, mime: 'image/webp' };
  }
  return { ok: false, reason: 'type' };
}

function readBlobAsDataUrl(blob: Blob): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error ?? new Error('File read failed'));
    reader.readAsDataURL(blob);
  });
}

/**
 * Scales a raster logo file (PNG, JPEG, or WEBP only; SVG rejected) to at most 256 px on its longest side
 * and encodes a compact inline data URL within the 64 KB decoded limit.
 */
export async function makeSignBrandLogoDataUrl(file: File): Promise<string> {
  const checkedType = validateSignLogoFileType(file);
  if (!checkedType.ok) {
    if (checkedType.reason === 'svg') {
      throw new ClientError('sign.branding.logoSvgRejected', (t) => t('sign.branding.logoSvgRejected'));
    }
    throw new ClientError('sign.branding.logoInvalidType', (t) => t('sign.branding.logoInvalidType'));
  }

  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(file);
  } catch {
    throw new ClientError('sign.branding.logoUnreadable', (t) => t('sign.branding.logoUnreadable'));
  }

  try {
    const targetMime = checkedType.mime === 'image/jpeg' ? 'image/jpeg' : 'image/png';
    for (const side of [SIGN_BRAND_LOGO_MAX_SIDE, 192, 128, 96]) {
      const size = scaleSignLogoDimensions(bitmap.width, bitmap.height, side);
      const canvas = document.createElement('canvas');
      canvas.width = size.width;
      canvas.height = size.height;
      const ctx = canvas.getContext('2d');
      if (!ctx) {
        throw new ClientError('sign.branding.logoUnreadable', (t) => t('sign.branding.logoUnreadable'));
      }
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(bitmap, 0, 0, size.width, size.height);
      const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, targetMime, 0.9));
      if (blob && blob.size <= SIGN_BRAND_LOGO_MAX_BYTES) {
        return readBlobAsDataUrl(blob);
      }
    }
    throw new ClientError('sign.branding.logoTooLarge', (t) =>
      t('sign.branding.logoTooLarge', { kb: String(SIGN_BRAND_LOGO_MAX_BYTES / 1024) }),
    );
  } finally {
    bitmap.close();
  }
}

/** Returns inline style carrying `--sign-brand-accent` when the hex passes strict #rrggbb validation. */
export function signBrandAccentStyle(accentColor: string | null | undefined): CSSProperties | undefined {
  if (!isValidSignBrandHex(accentColor)) return undefined;
  return { ['--sign-brand-accent' as string]: accentColor } as CSSProperties;
}
