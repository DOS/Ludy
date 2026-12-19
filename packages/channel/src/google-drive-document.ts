// SPDX-License-Identifier: AGPL-3.0-only
// Server-side Google Drive document downloader for eSign (#10245, ADR-0025 drive.file Picker).
// Reads a single file the member picked in Google Picker using the member's connected Google OAuth token
// (opened only in the worker). Strictly allowlists https://www.googleapis.com/drive/v3/files/{fileId},
// enforces fileId format, 3-MIME allowlist (PDF, DOCX, Google Docs export to PDF), <= 25 MiB cap
// (<= 10 MiB for DOCX), and magic-byte validation. Never logs or returns tokens or raw Google bodies.
import { GOOGLE_DRIVE_DOWNLOAD_HOST, GOOGLE_DRIVE_REDIRECT_SUFFIX } from './meeting-google.ts';
import { allowlistedFetch, type Fetch } from './oauth.ts';

export const GOOGLE_DRIVE_FILE_ID_PATTERN = /^[A-Za-z0-9_-]{8,128}$/;
export const GOOGLE_DRIVE_PDF_MIME = 'application/pdf';
export const GOOGLE_DRIVE_DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
export const GOOGLE_DRIVE_GDOC_MIME = 'application/vnd.google-apps.document';
export const GOOGLE_DRIVE_SIGN_ALLOWED_MIMES = [
  GOOGLE_DRIVE_PDF_MIME,
  GOOGLE_DRIVE_DOCX_MIME,
  GOOGLE_DRIVE_GDOC_MIME,
] as const;

export const GOOGLE_DRIVE_SIGN_MAX_BYTES = 25 * 1024 * 1024;
export const GOOGLE_DRIVE_SIGN_DOCX_MAX_BYTES = 10 * 1024 * 1024;

const PDF_MAGIC = [0x25, 0x50, 0x44, 0x46, 0x2d] as const;
const ZIP_MAGIC = [0x50, 0x4b, 0x03, 0x04] as const;
const OLE2_MAGIC = [0xd0, 0xcf, 0x11, 0xe0] as const;
const MAX_REDIRECT_HOPS = 3;

export type GoogleDriveDocumentSourceKind = 'pdf' | 'docx' | 'google_doc';

export type GoogleDriveDocumentErrorCode =
  | 'invalid_file_id'
  | 'connection_expired'
  | 'not_found'
  | 'unsupported_type'
  | 'too_large'
  | 'invalid_file'
  | 'ole2_unsupported'
  | 'platform_unavailable'
  | 'platform_refused';

export class GoogleDriveDocumentError extends Error {
  readonly code: GoogleDriveDocumentErrorCode;
  constructor(code: GoogleDriveDocumentErrorCode, message?: string) {
    super(message ?? code);
    this.name = 'GoogleDriveDocumentError';
    this.code = code;
  }
}

export interface GoogleDriveDocumentResult {
  fileId: string;
  filename: string;
  mimeType: (typeof GOOGLE_DRIVE_SIGN_ALLOWED_MIMES)[number];
  sourceKind: GoogleDriveDocumentSourceKind;
  bytes: Uint8Array;
}

export interface GoogleDriveDocumentDownloadStream {
  status: number;
  body: ReadableStream<Uint8Array> | AsyncIterable<Uint8Array> | null;
  contentLength?: number | null | undefined;
  release?: (() => void) | undefined;
}

export interface DownloadGoogleDriveDocumentInput {
  accessToken: string;
  fileId: string;
  fetch?: Fetch | undefined;
  openStream?: (
    url: string,
    headers: Record<string, string>,
    maxBytes: number,
    signal?: AbortSignal,
  ) => Promise<GoogleDriveDocumentDownloadStream>;
  maxPdfBytes?: number | undefined;
  maxDocxBytes?: number | undefined;
  signal?: AbortSignal | undefined;
}

function startsWith(bytes: Uint8Array, prefix: readonly number[]): boolean {
  if (bytes.byteLength < prefix.length) return false;
  return prefix.every((b, idx) => bytes[idx] === b);
}

function isRedirectHostAllowed(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return host === GOOGLE_DRIVE_DOWNLOAD_HOST || host === GOOGLE_DRIVE_REDIRECT_SUFFIX || host.endsWith(`.${GOOGLE_DRIVE_REDIRECT_SUFFIX}`);
}

function sanitizeDriveFilename(rawName: unknown, sourceKind: GoogleDriveDocumentSourceKind): string {
  const fallback = sourceKind === 'docx' ? 'hop-dong.docx' : 'hop-dong.pdf';
  const raw = typeof rawName === 'string' ? rawName : '';
  const leaf = raw.split(/[\\/]/).pop() ?? '';
  // oxlint-disable-next-line no-control-regex
  const cleaned = leaf.replace(/[\u0000-\u001f\u007f]/g, '').trim();
  if (!cleaned) return fallback;
  const ext = sourceKind === 'docx' ? '.docx' : '.pdf';
  const hasExpectedExt = cleaned.toLowerCase().endsWith(ext);
  const withExt = hasExpectedExt ? cleaned : `${cleaned.replace(/\.(pdf|docx|doc)$/i, '') || 'hop-dong'}${ext}`;
  if (withExt.length <= 255) return withExt;
  return `${withExt.slice(0, 255 - ext.length)}${ext}`;
}

function mapHttpStatusError(status: number): GoogleDriveDocumentError {
  if (status === 401 || status === 403) {
    return new GoogleDriveDocumentError('connection_expired', `Google Drive refused the grant (${status})`);
  }
  if (status === 404) {
    return new GoogleDriveDocumentError('not_found', 'Google Drive file not found or not accessible');
  }
  if (status === 429 || status >= 500) {
    return new GoogleDriveDocumentError('platform_unavailable', `Google Drive answered ${status}`);
  }
  return new GoogleDriveDocumentError('platform_refused', `Google Drive answered ${status}`);
}

async function readStatusError(response: Response): Promise<GoogleDriveDocumentError> {
  if (response.status === 403) {
    // Read only a small JSON reason snippet to distinguish quota/export-size errors from expired/missing auth.
    const raw = await response.json().catch(() => null) as { error?: { errors?: Array<{ reason?: unknown }> } } | null;
    const reason = typeof raw?.error?.errors?.[0]?.reason === 'string' ? raw.error.errors[0].reason : '';
    if (reason === 'exportSizeLimitExceeded') {
      return new GoogleDriveDocumentError('too_large', 'Google Docs export exceeded Google Drive size limit');
    }
    if (reason === 'rateLimitExceeded' || reason === 'userRateLimitExceeded') {
      return new GoogleDriveDocumentError('platform_unavailable', 'Google Drive rate limit exceeded');
    }
    return new GoogleDriveDocumentError('connection_expired', 'Google Drive refused the grant (403)');
  }
  await response.body?.cancel().catch(() => undefined);
  return mapHttpStatusError(response.status);
}

function isReadableStream(body: ReadableStream<Uint8Array> | AsyncIterable<Uint8Array>): body is ReadableStream<Uint8Array> {
  return typeof (body as ReadableStream<Uint8Array>).getReader === 'function';
}

async function readBoundedBody(body: ReadableStream<Uint8Array> | AsyncIterable<Uint8Array> | null, maxBytes: number): Promise<Uint8Array> {
  if (!body) throw new GoogleDriveDocumentError('invalid_file', 'Google Drive returned an empty body');
  const chunks: Uint8Array[] = [];
  let total = 0;
  if (isReadableStream(body)) {
    const reader = body.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => undefined);
          throw new GoogleDriveDocumentError('too_large', 'Google Drive file exceeded the size limit');
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
  } else {
    for await (const value of body) {
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        throw new GoogleDriveDocumentError('too_large', 'Google Drive file exceeded the size limit');
      }
      chunks.push(value);
    }
  }
  if (total === 0) {
    throw new GoogleDriveDocumentError('invalid_file', 'Google Drive file is empty');
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

async function openDownloadWithFetch(
  baseFetch: Fetch,
  firstUrl: string,
  headers: Record<string, string>,
  signal?: AbortSignal,
): Promise<GoogleDriveDocumentDownloadStream> {
  let currentUrl = firstUrl;
  let sendAuth = true;
  for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop += 1) {
    let parsed: URL;
    try {
      parsed = new URL(currentUrl);
    } catch {
      throw new GoogleDriveDocumentError('platform_refused', 'Invalid redirect URL from Google Drive');
    }
    if (parsed.protocol !== 'https:' || (hop === 0 ? parsed.hostname.toLowerCase() !== GOOGLE_DRIVE_DOWNLOAD_HOST : !isRedirectHostAllowed(parsed.hostname))) {
      throw new GoogleDriveDocumentError('platform_refused', 'Google Drive redirect host is not allowed');
    }
    let response: Response;
    try {
      response = await baseFetch(parsed.toString(), {
        method: 'GET',
        headers: sendAuth ? headers : {},
        redirect: 'manual',
        ...(signal ? { signal } : {}),
      });
    } catch {
      throw new GoogleDriveDocumentError('platform_unavailable', 'Google Drive did not answer');
    }
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      await response.body?.cancel().catch(() => undefined);
      if (!location || hop === MAX_REDIRECT_HOPS) {
        throw new GoogleDriveDocumentError('platform_refused', 'Google Drive redirect could not be followed');
      }
      let next: URL;
      try {
        next = new URL(location, parsed);
      } catch {
        throw new GoogleDriveDocumentError('platform_refused', 'Invalid redirect URL from Google Drive');
      }
      sendAuth = next.hostname.toLowerCase() === GOOGLE_DRIVE_DOWNLOAD_HOST;
      currentUrl = next.toString();
      continue;
    }
    const lenHeader = response.headers.get('content-length');
    const parsedLen = lenHeader !== null && /^\d+$/.test(lenHeader.trim()) ? Number(lenHeader.trim()) : null;
    return {
      status: response.status,
      body: response.body,
      contentLength: parsedLen !== null && Number.isSafeInteger(parsedLen) ? parsedLen : null,
      release: () => {
        void response.body?.cancel().catch(() => undefined);
      },
    };
  }
  throw new GoogleDriveDocumentError('platform_refused', 'Too many redirects from Google Drive');
}

export async function downloadGoogleDriveDocument(input: DownloadGoogleDriveDocumentInput): Promise<GoogleDriveDocumentResult> {
  if (!GOOGLE_DRIVE_FILE_ID_PATTERN.test(input.fileId)) {
    throw new GoogleDriveDocumentError('invalid_file_id', 'Invalid Google Drive file ID');
  }
  if (!input.accessToken) {
    throw new GoogleDriveDocumentError('connection_expired', 'Missing Google access token');
  }

  const maxPdfBytes = input.maxPdfBytes ?? GOOGLE_DRIVE_SIGN_MAX_BYTES;
  const maxDocxBytes = input.maxDocxBytes ?? GOOGLE_DRIVE_SIGN_DOCX_MAX_BYTES;
  const encodedId = encodeURIComponent(input.fileId);
  const metadataUrl = `https://${GOOGLE_DRIVE_DOWNLOAD_HOST}/drive/v3/files/${encodedId}?fields=id,name,mimeType,size`;
  const metadataFetch = allowlistedFetch([GOOGLE_DRIVE_DOWNLOAD_HOST], input.fetch);
  const authHeaders = { authorization: `Bearer ${input.accessToken}` };

  let metadataRes: Response;
  try {
    metadataRes = await metadataFetch(metadataUrl, {
      method: 'GET',
      headers: { ...authHeaders, accept: 'application/json' },
      redirect: 'error',
      ...(input.signal ? { signal: input.signal } : {}),
    });
  } catch {
    throw new GoogleDriveDocumentError('platform_unavailable', 'Google Drive metadata request failed');
  }

  if (!metadataRes.ok) {
    throw await readStatusError(metadataRes);
  }

  const metadata = (await metadataRes.json().catch(() => null)) as Record<string, unknown> | null;
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) {
    throw new GoogleDriveDocumentError('platform_unavailable', 'Google Drive returned unreadable metadata');
  }

  const mimeType = typeof metadata.mimeType === 'string' ? metadata.mimeType.trim() : '';
  let sourceKind: GoogleDriveDocumentSourceKind;
  let downloadUrl: string;
  let maxBytes: number;
  if (mimeType === GOOGLE_DRIVE_PDF_MIME) {
    sourceKind = 'pdf';
    downloadUrl = `https://${GOOGLE_DRIVE_DOWNLOAD_HOST}/drive/v3/files/${encodedId}?alt=media`;
    maxBytes = maxPdfBytes;
  } else if (mimeType === GOOGLE_DRIVE_DOCX_MIME) {
    sourceKind = 'docx';
    downloadUrl = `https://${GOOGLE_DRIVE_DOWNLOAD_HOST}/drive/v3/files/${encodedId}?alt=media`;
    maxBytes = maxDocxBytes;
  } else if (mimeType === GOOGLE_DRIVE_GDOC_MIME) {
    sourceKind = 'google_doc';
    downloadUrl = `https://${GOOGLE_DRIVE_DOWNLOAD_HOST}/drive/v3/files/${encodedId}/export?mimeType=application%2Fpdf`;
    maxBytes = maxPdfBytes;
  } else {
    throw new GoogleDriveDocumentError('unsupported_type', 'Only PDF, DOCX, and Google Docs files are supported');
  }

  if (metadata.size !== undefined && metadata.size !== null) {
    const declaredSize = Number(metadata.size);
    if (Number.isFinite(declaredSize) && declaredSize > maxBytes) {
      throw new GoogleDriveDocumentError('too_large', 'Google Drive file exceeds maximum allowed size');
    }
  }

  const stream = input.openStream
    ? await input.openStream(downloadUrl, authHeaders, maxBytes, input.signal)
    : await openDownloadWithFetch(input.fetch ?? fetch, downloadUrl, authHeaders, input.signal);

  let bytes: Uint8Array;
  try {
    if (stream.status < 200 || stream.status >= 300) {
      throw mapHttpStatusError(stream.status);
    }
    if (typeof stream.contentLength === 'number' && stream.contentLength > maxBytes) {
      throw new GoogleDriveDocumentError('too_large', 'Google Drive file exceeds maximum allowed size');
    }
    bytes = await readBoundedBody(stream.body, maxBytes);
  } finally {
    stream.release?.();
  }

  if (sourceKind === 'docx') {
    if (startsWith(bytes, OLE2_MAGIC)) {
      throw new GoogleDriveDocumentError('ole2_unsupported', 'Legacy .doc or password-protected OLE2 files are not supported');
    }
    if (!startsWith(bytes, ZIP_MAGIC)) {
      throw new GoogleDriveDocumentError('invalid_file', 'Downloaded DOCX file does not have a valid ZIP header');
    }
  } else {
    if (!startsWith(bytes, PDF_MAGIC)) {
      throw new GoogleDriveDocumentError('invalid_file', 'Downloaded PDF file does not have a valid %PDF- header');
    }
  }

  return {
    fileId: input.fileId,
    filename: sanitizeDriveFilename(metadata.name, sourceKind),
    mimeType: mimeType as (typeof GOOGLE_DRIVE_SIGN_ALLOWED_MIMES)[number],
    sourceKind,
    bytes,
  };
}
