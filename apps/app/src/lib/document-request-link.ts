// SPDX-License-Identifier: AGPL-3.0-only
// Browser-side helpers for the public Finance document-request upload page (#9726, Wave 4B Step 2-2).
// Token stays strictly in the URL hash fragment (/-/doc-upload#<token>) and goes to the API only in
// the POST body (or x-document-request-token header on multipart upload for pre-parse rate limiting),
// never in a query string, with credentials omitted and no Referer.
import {
  DOCUMENT_REQUEST_TOKEN_PATTERN,
  type DocumentRequestPublicUploadResult,
  type DocumentRequestPublicView,
} from '@ludy/kernel-contract';
import { apiUrl } from './api-base.ts';
import { apiErrorFromResponse } from './errors.ts';

export { addNoindexMeta, copyText, type CopyEnv, type RobotsDocument } from './minutes-link.ts';
export { subscribeToHash } from './quote-hash.ts';

export const DOCUMENT_REQUEST_UPLOAD_PATH = '/-/doc-upload';
export const DOCUMENT_REQUEST_MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
export const DOCUMENT_REQUEST_ACCEPT_ATTR =
  '.pdf,.jpg,.jpeg,.png,.webp,.xml,application/pdf,image/jpeg,image/png,image/webp,application/xml,text/xml';

const ALLOWED_EXTENSIONS = new Set(['.pdf', '.jpg', '.jpeg', '.png', '.webp', '.xml']);
const ALLOWED_MIME_TYPES = new Set([
  'application/pdf',
  'image/jpeg',
  'image/png',
  'image/webp',
  'application/xml',
  'text/xml',
]);

export type DocumentRequestFileValidationError = 'empty' | 'too_large' | 'unsupported_type';

// Reads the capability token strictly from the URL fragment (#<token>), never from the query string.
export const documentRequestTokenOfHash = (): string | null => {
  const token = window.location.hash.replace(/^#/, '');
  return DOCUMENT_REQUEST_TOKEN_PATTERN.test(token) ? token : null;
};

// Builds the full public upload URL carrying the capability token in the fragment.
export const documentRequestShareUrl = (origin: string, token: string): string =>
  `${origin.replace(/\/+$/, '')}${DOCUMENT_REQUEST_UPLOAD_PATH}#${token}`;

// Client-side preflight hint before uploading; the server still enforces magic-byte sniffing and 10 MiB cap.
export function validateDocumentRequestFile(file: {
  name: string;
  size: number;
  type?: string;
}): DocumentRequestFileValidationError | null {
  if (file.size <= 0) return 'empty';
  if (file.size > DOCUMENT_REQUEST_MAX_UPLOAD_BYTES) return 'too_large';
  const lowerName = file.name.toLowerCase();
  const dot = lowerName.lastIndexOf('.');
  const ext = dot >= 0 ? lowerName.slice(dot) : '';
  const mime = (file.type ?? '').toLowerCase().trim();
  if (!ALLOWED_EXTENSIONS.has(ext) && !ALLOWED_MIME_TYPES.has(mime)) {
    return 'unsupported_type';
  }
  return null;
}

// Loads the public checklist for a document-request upload token. Returns null on 404 (opaque invalid/expired/revoked/completed).
export async function loadDocumentRequestPublicView(
  token: string,
  doFetch: typeof fetch = fetch,
): Promise<DocumentRequestPublicView | null> {
  const res = await doFetch(apiUrl('/api/finance/document-request/view'), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token }),
    credentials: 'omit',
    referrerPolicy: 'no-referrer',
  });
  if (res.status === 404) return null;
  if (!res.ok) throw await apiErrorFromResponse(res);
  return (await res.json()) as DocumentRequestPublicView;
}

// Uploads a document file against a public document-request token (optionally linked to a specific requested bank line).
export async function uploadDocumentRequestFile(
  params: { token: string; file: File; itemId?: string },
  doFetch: typeof fetch = fetch,
): Promise<DocumentRequestPublicUploadResult> {
  const form = new FormData();
  form.set('token', params.token);
  if (params.itemId) {
    form.set('itemId', params.itemId);
  }
  form.set('file', params.file, params.file.name);
  const res = await doFetch(apiUrl('/api/finance/document-request/upload'), {
    method: 'POST',
    headers: { 'x-document-request-token': params.token },
    body: form,
    credentials: 'omit',
    referrerPolicy: 'no-referrer',
  });
  if (!res.ok) throw await apiErrorFromResponse(res);
  return (await res.json()) as DocumentRequestPublicUploadResult;
}
