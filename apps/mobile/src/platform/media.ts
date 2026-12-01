// SPDX-License-Identifier: AGPL-3.0-only
// Platform ports for mobile receipt capture (camera / photo library) and safe local URI byte reads (issues #4887, #5636).
// Keeps native camera/picker adapters behind a clean port so the capture flow stays testable without native modules and avoids
// introducing extra storage or unapproved dependencies.

export interface CapturedReceiptAsset {
  /** Local device URI (file://, content://, ph://, assets-library://), or null when bytes are supplied directly. */
  uri: string | null;
  /** Optional in-memory bytes when available directly from capture or tests. */
  bytes?: Uint8Array | null;
  /** Original filename from the camera or picker (sanitized before upload). */
  filename: string;
  /** Declared MIME type (e.g. image/jpeg, image/png, image/webp, application/pdf). */
  mimeType: string;
  /** File size in bytes. */
  sizeBytes: number;
}

export type PickReceiptResult =
  | { status: 'picked'; asset: CapturedReceiptAsset }
  | { status: 'cancelled' }
  | { status: 'permission-denied' }
  | { status: 'unavailable' }
  | { status: 'error' };

export interface ReceiptMediaPort {
  isCameraAvailable(): boolean;
  isLibraryAvailable(): boolean;
  capturePhoto(): Promise<PickReceiptResult>;
  pickImage(): Promise<PickReceiptResult>;
}

export interface ReceiptBlobPort {
  readBytes(uri: string): Promise<Uint8Array>;
}

const ALLOWED_LOCAL_URI_RE = /^(?:file|content|ph|assets-library):\/\//i;
const SAFE_FILE_URI_RE = /^file:\/\/(?:localhost)?\//i;
const SCHEME_AUTHORITY_RE = /^[a-z][a-z0-9+.-]*:\/\/[^/]*/i;
// oxlint-disable-next-line no-control-regex
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const MAX_LOCAL_URI_LENGTH = 2048;

function hasUnsafeUriSegment(segment: string): boolean {
  if (segment === '.' || segment === '..') return true;
  let decoded: string;
  try {
    decoded = decodeURIComponent(segment);
  } catch {
    return true;
  }
  if (decoded === '.' || decoded === '..' || decoded.includes('/') || decoded.includes('\\')) {
    return true;
  }
  return false;
}

export function isSafeLocalReceiptUri(uri: string | null | undefined): uri is string {
  if (typeof uri !== 'string') return false;
  const trimmed = uri.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_LOCAL_URI_LENGTH) return false;
  if (CONTROL_CHAR_RE.test(trimmed)) return false;
  if (!ALLOWED_LOCAL_URI_RE.test(trimmed)) return false;
  if (/^file:\/\//i.test(trimmed) && !SAFE_FILE_URI_RE.test(trimmed)) return false;
  const withoutSchemeAuthority = trimmed.replace(SCHEME_AUTHORITY_RE, '');
  const pathOnly = withoutSchemeAuthority.split(/[?#]/, 1)[0] ?? '';
  for (const segment of pathOnly.split(/[\\/]/)) {
    if (segment && hasUnsafeUriSegment(segment)) return false;
  }
  return true;
}

const unavailableMediaPort: ReceiptMediaPort = {
  isCameraAvailable: () => false,
  isLibraryAvailable: () => false,
  capturePhoto: async () => ({ status: 'unavailable' }),
  pickImage: async () => ({ status: 'unavailable' }),
};

export const deviceReceiptMedia: ReceiptMediaPort = unavailableMediaPort;

/**
 * Reads local receipt bytes from a device URI using fetch(). Only safe local device schemes are permitted so a corrupted
 * queue entry can never trigger an outbound network request or SSRF.
 */
export const deviceReceiptBlobPort: ReceiptBlobPort = {
  async readBytes(uri: string): Promise<Uint8Array> {
    if (!isSafeLocalReceiptUri(uri)) {
      throw new Error('unsafe-local-uri');
    }
    const response = await fetch(uri);
    if (!response.ok) {
      throw new Error('local-read-failed');
    }
    const buffer = await response.arrayBuffer();
    return new Uint8Array(buffer);
  },
};
