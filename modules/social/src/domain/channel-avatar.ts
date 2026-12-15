// SPDX-License-Identifier: AGPL-3.0-only
// Channel real avatar bounds and binary-magic validation (#9013): mirrors the SQL CHECK constraint on
// ludy_social.channel_policy.avatar_data_url (raster PNG/JPEG/WebP only, never SVG or HTML).
import { sniffLogoType, type BrandLogoType } from './report-branding.ts';

export const CHANNEL_AVATAR_MAX_BYTES = 131_072;
export const CHANNEL_AVATAR_RAW_MAX_BYTES = 98_304;
export const CHANNEL_AVATAR_SYNC_BATCH_MAX = 50;
export const CHANNEL_AVATAR_PROVIDERS = ['facebook_page', 'instagram'] as const;

const AVATAR_DATA_URL = /^data:(image\/(?:png|webp|jpeg));base64,((?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?)$/;

export type AvatarDataUrlCheck = { ok: true; mime: BrandLogoType; bytes: number } | { ok: false; reason: 'size' | 'type' };

/** Validates an inline raster avatar data URL against canonical base64, SQL byte ceiling, and magic bytes. */
export function checkAvatarDataUrl(url: string): AvatarDataUrlCheck {
  if (url.length > CHANNEL_AVATAR_MAX_BYTES) return { ok: false, reason: 'size' };
  const match = AVATAR_DATA_URL.exec(url);
  if (!match) return { ok: false, reason: 'type' };
  const declared = match[1] as BrandLogoType;
  const data = match[2] as string;
  if (data.length < 16) return { ok: false, reason: 'type' };
  const padding = data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0;
  const bytes = (data.length / 4) * 3 - padding;
  if (bytes <= 0) return { ok: false, reason: 'type' };
  if (bytes > CHANNEL_AVATAR_RAW_MAX_BYTES) return { ok: false, reason: 'size' };
  let head: string;
  try {
    head = atob(data.slice(0, 16));
  } catch {
    return { ok: false, reason: 'type' };
  }
  const magic = Uint8Array.from(head, (ch) => ch.charCodeAt(0));
  if (sniffLogoType(magic) !== declared) return { ok: false, reason: 'type' };
  return { ok: true, mime: declared, bytes };
}
