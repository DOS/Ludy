// SPDX-License-Identifier: AGPL-3.0-only
// Pure helpers for offline eSign QR verification URLs and #sha256= fragment parsing (Wave 39E, Slice 116, #12010).
// Strict 64-hex validation ensures zero PII, zero secrets, and safe rejection of malformed or hostile fragments.

export const VERIFY_QR_PATH = '/-/sign/verify';
export const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;

/** Normalizes a candidate SHA-256 digest to 64 lowercase hex chars, or returns null if malformed. */
export function normalizeVerifySha256(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim().toLowerCase();
  return SHA256_HEX_PATTERN.test(trimmed) ? trimmed : null;
}

/**
 * Builds the fragment-only public verification URL for the offline QR code:
 * `https://<origin>/-/sign/verify#sha256=<64-hex>`.
 * Rejects non-http(s) origins (such as javascript:, data:, file:) and malformed hashes.
 */
export function buildVerifyQrUrl(
  origin: string | null | undefined,
  sha256: string | null | undefined,
): string | null {
  const normalizedHash = normalizeVerifySha256(sha256);
  if (!normalizedHash || typeof origin !== 'string') return null;
  const trimmedOrigin = origin.trim();
  if (!trimmedOrigin) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmedOrigin);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
  if (!parsed.origin || parsed.origin === 'null') return null;
  return `${parsed.origin}${VERIFY_QR_PATH}#sha256=${normalizedHash}`;
}

/**
 * Strictly parses `#sha256=<64-hex>` (or combined `#code=...&sha256=<64-hex>`) from a URL fragment.
 * Returns normalized 64-char lowercase hex, or null on missing, malformed, duplicate, or hostile inputs.
 */
export function parseVerifySha256Fragment(hash: string | null | undefined): string | null {
  if (typeof hash !== 'string') return null;
  const trimmed = hash.trim();
  if (!trimmed) return null;
  const raw = trimmed.startsWith('#') ? trimmed.slice(1) : trimmed;
  if (!raw || !raw.includes('=')) return null;

  // Reject HTML/script delimiters, whitespace, or control/format chars in the fragment.
  if (/[<>'"`\s\p{Cc}\p{Cf}]/u.test(raw)) return null;

  let matched: string | null = null;
  let seen = 0;
  for (const segment of raw.split('&')) {
    const eqIndex = segment.indexOf('=');
    if (eqIndex <= 0) continue;
    const key = segment.slice(0, eqIndex);
    if (key !== 'sha256') continue;
    seen += 1;
    if (seen > 1) return null;
    matched = normalizeVerifySha256(segment.slice(eqIndex + 1));
  }
  return matched;
}

/** Formats a valid 64-hex SHA-256 digest as a compact prefix for banners (e.g. `a1b2c3d4e5f6`). */
export function formatShortSha256(sha256: string | null | undefined, length = 12): string {
  const normalized = normalizeVerifySha256(sha256);
  if (!normalized) return '';
  const clamped = Math.max(8, Math.min(64, Math.floor(length)));
  return normalized.slice(0, clamped);
}
