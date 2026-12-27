// SPDX-License-Identifier: AGPL-3.0-only
// Projects Wave 39B Slice 2 (#12337): Typed client wrappers, PNG/JPEG/WebP file pre-validation,
// authenticated site log photo upload & blob fetch, and public Client Portal POST-only photo fetch
// (header-only token, zero URL tokens, default same-origin credentials for split-origin CORS).
import {
  PORTAL_SESSION_HEADER,
  PORTAL_TOKEN_HEADER,
  PROJECT_PORTAL_TOKEN_PATTERN,
  PROJECT_SITE_LOG_PHOTO_ALLOWED_MIMES,
  PROJECT_SITE_LOG_PHOTO_CAPTION_MAX,
  PROJECT_SITE_LOG_PHOTO_MAX_BYTES,
  zProjectPortalSiteLogPhotoInput,
  zProjectSiteLogPhotoUploadResult,
  type ProjectSiteLogCreateInput,
  type ProjectSiteLogDeleteInput,
  type ProjectSiteLogDeleteResult,
  type ProjectSiteLogDetail,
  type ProjectSiteLogGetInput,
  type ProjectSiteLogListInput,
  type ProjectSiteLogListResult,
  type ProjectSiteLogMutateResult,
  type ProjectSiteLogPhotoAllowedMime,
  type ProjectSiteLogPhotoDeleteInput,
  type ProjectSiteLogPhotoDeleteResult,
  type ProjectSiteLogPhotoKind,
  type ProjectSiteLogPhotoMutateResult,
  type ProjectSiteLogPhotoUpdateInput,
  type ProjectSiteLogPhotoUploadResult,
  type ProjectSiteLogPublishInput,
  type ProjectSiteLogStatus,
  type ProjectSiteLogUpdateInput,
  type ProjectSiteLogWeather,
} from '@ludy/kernel-contract';
import { apiUrl } from './api-base.ts';
import { apiErrorFromResponse } from './errors.ts';
import { forgetPortalSessionToken, loadPortalSessionToken } from './project-portal.ts';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const PROJECT_SITE_LOG_PHOTO_ALLOWED_EXTENSIONS = [
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
] as const;

export const PROJECT_SITE_LOG_PHOTO_ACCEPT_ATTR = PROJECT_SITE_LOG_PHOTO_ALLOWED_EXTENSIONS.join(',');

const ALLOWED_EXT_SET = new Set<string>(PROJECT_SITE_LOG_PHOTO_ALLOWED_EXTENSIONS);
const ALLOWED_MIME_SET = new Set<string>(PROJECT_SITE_LOG_PHOTO_ALLOWED_MIMES);
const BLOCKED_EXT_SET = new Set<string>([
  '.svg',
  '.svgz',
  '.html',
  '.htm',
  '.xhtml',
  '.xml',
  '.js',
  '.mjs',
  '.cjs',
  '.css',
]);
const BLOCKED_MIME_SET = new Set<string>([
  'image/svg+xml',
  'text/html',
  'application/xhtml+xml',
  'application/xml',
  'text/xml',
  'text/javascript',
  'application/javascript',
]);

export type ProjectSiteLogPhotoValidationReason =
  | 'empty'
  | 'tooLarge'
  | 'blockedExtension'
  | 'unsupportedType';

export type ProjectSiteLogPhotoValidationResult =
  | { ok: true }
  | { ok: false; reason: ProjectSiteLogPhotoValidationReason };

function extractLowerDotExtension(name: string | null | undefined): string {
  if (!name) return '';
  const trimmed = name.trim();
  const dot = trimmed.lastIndexOf('.');
  if (dot <= 0 || dot === trimmed.length - 1) return '';
  return trimmed.slice(dot).toLowerCase();
}

function normalizeMime(type: string | null | undefined): string {
  if (!type) return '';
  return type.split(';')[0]?.trim().toLowerCase() ?? '';
}

function isBrowserAliasMimeForExt(mime: string, ext: string): boolean {
  if (ext === '.jpg' || ext === '.jpeg') {
    return mime === 'image/jpg' || mime === 'image/pjpeg';
  }
  if (ext === '.png') {
    return mime === 'image/x-png';
  }
  return false;
}

export function isSafeSiteLogPhotoMime(
  mime: string | null | undefined,
): mime is ProjectSiteLogPhotoAllowedMime {
  return ALLOWED_MIME_SET.has(normalizeMime(mime));
}

/**
 * Client-side pre-validation matching Wave 39B S1 server enforcement:
 * <= 10 MiB, PNG/JPEG/WebP only, explicitly rejecting SVG/HTML/XML/JS.
 */
export function validateProjectSiteLogPhotoFile(file: {
  name?: string | null;
  type?: string | null;
  size?: number | null;
}): ProjectSiteLogPhotoValidationResult {
  if (typeof file.size === 'number' && file.size <= 0) {
    return { ok: false, reason: 'empty' };
  }
  if (typeof file.size === 'number' && file.size > PROJECT_SITE_LOG_PHOTO_MAX_BYTES) {
    return { ok: false, reason: 'tooLarge' };
  }

  const ext = extractLowerDotExtension(file.name);
  const mime = normalizeMime(file.type);

  if (BLOCKED_EXT_SET.has(ext) || BLOCKED_MIME_SET.has(mime)) {
    return { ok: false, reason: 'blockedExtension' };
  }

  if (ext) {
    if (!ALLOWED_EXT_SET.has(ext)) {
      return { ok: false, reason: 'unsupportedType' };
    }
    if (
      mime &&
      mime !== 'application/octet-stream' &&
      !ALLOWED_MIME_SET.has(mime) &&
      !isBrowserAliasMimeForExt(mime, ext)
    ) {
      return { ok: false, reason: 'unsupportedType' };
    }
    return { ok: true };
  }

  if (mime && ALLOWED_MIME_SET.has(mime)) {
    return { ok: true };
  }

  return { ok: false, reason: 'unsupportedType' };
}

export function siteLogStatusBadgeVariant(
  status: ProjectSiteLogStatus,
): 'outline' | 'success' {
  return status === 'published' ? 'success' : 'outline';
}

export function siteLogWeatherBadgeVariant(
  weather: ProjectSiteLogWeather,
): 'warning' | 'secondary' | 'brand' | 'destructive' | 'outline' {
  if (weather === 'sunny') return 'warning';
  if (weather === 'cloudy') return 'secondary';
  if (weather === 'rainy') return 'brand';
  if (weather === 'stormy') return 'destructive';
  return 'outline';
}

export function siteLogPhotoKindBadgeVariant(
  kind: ProjectSiteLogPhotoKind,
): 'secondary' | 'success' | 'brand' | 'destructive' {
  if (kind === 'before') return 'secondary';
  if (kind === 'after') return 'success';
  if (kind === 'issue') return 'destructive';
  return 'brand';
}

export function projectSiteLogPhotoUploadPath(projectId: string, logId: string): string {
  return `/api/projects/${encodeURIComponent(projectId)}/site-logs/${encodeURIComponent(logId)}/photos`;
}

export function projectSiteLogPhotoDownloadPath(photoId: string): string {
  return `/api/projects/site-logs/photos/${encodeURIComponent(photoId)}`;
}

// ---------------------------------------------------------------------------
// Authenticated Internal Site Logs RPC & Photo Wrappers
// Dynamically resolve workspace RPC/http-fetch only when called so public portal
// routes importing this module never statically bundle workspace auth chunks.
// ---------------------------------------------------------------------------

export interface ProjectSiteLogsRpcClient {
  list: (input: ProjectSiteLogListInput) => Promise<ProjectSiteLogListResult>;
  get: (input: ProjectSiteLogGetInput) => Promise<ProjectSiteLogDetail>;
  create: (input: ProjectSiteLogCreateInput & { idempotencyKey: string }) => Promise<ProjectSiteLogMutateResult>;
  update: (input: ProjectSiteLogUpdateInput & { idempotencyKey: string }) => Promise<ProjectSiteLogMutateResult>;
  publish: (input: ProjectSiteLogPublishInput & { idempotencyKey: string }) => Promise<ProjectSiteLogMutateResult>;
  delete: (input: ProjectSiteLogDeleteInput & { idempotencyKey: string }) => Promise<ProjectSiteLogDeleteResult>;
  photoUpdate: (
    input: ProjectSiteLogPhotoUpdateInput & { idempotencyKey: string },
  ) => Promise<ProjectSiteLogPhotoMutateResult>;
  photoDelete: (
    input: ProjectSiteLogPhotoDeleteInput & { idempotencyKey: string },
  ) => Promise<ProjectSiteLogPhotoDeleteResult>;
}

async function resolveSiteLogsRpc(rpc?: ProjectSiteLogsRpcClient): Promise<ProjectSiteLogsRpcClient> {
  if (rpc) return rpc;
  const mod = await import('./api.ts');
  return mod.client.projects.siteLogs as unknown as ProjectSiteLogsRpcClient;
}

export async function listProjectSiteLogs(
  input: ProjectSiteLogListInput,
  rpc?: ProjectSiteLogsRpcClient,
): Promise<ProjectSiteLogListResult> {
  return (await resolveSiteLogsRpc(rpc)).list(input);
}

export async function getProjectSiteLog(
  input: ProjectSiteLogGetInput,
  rpc?: ProjectSiteLogsRpcClient,
): Promise<ProjectSiteLogDetail> {
  return (await resolveSiteLogsRpc(rpc)).get(input);
}

export async function createProjectSiteLog(
  input: ProjectSiteLogCreateInput & { idempotencyKey?: string },
  rpc?: ProjectSiteLogsRpcClient,
): Promise<ProjectSiteLogMutateResult> {
  return (await resolveSiteLogsRpc(rpc)).create({
    ...input,
    idempotencyKey: input.idempotencyKey ?? crypto.randomUUID(),
  });
}

export async function updateProjectSiteLog(
  input: ProjectSiteLogUpdateInput & { idempotencyKey?: string },
  rpc?: ProjectSiteLogsRpcClient,
): Promise<ProjectSiteLogMutateResult> {
  return (await resolveSiteLogsRpc(rpc)).update({
    ...input,
    idempotencyKey: input.idempotencyKey ?? crypto.randomUUID(),
  });
}

export async function publishProjectSiteLog(
  input: ProjectSiteLogPublishInput & { idempotencyKey?: string },
  rpc?: ProjectSiteLogsRpcClient,
): Promise<ProjectSiteLogMutateResult> {
  return (await resolveSiteLogsRpc(rpc)).publish({
    ...input,
    idempotencyKey: input.idempotencyKey ?? crypto.randomUUID(),
  });
}

export async function deleteProjectSiteLog(
  input: ProjectSiteLogDeleteInput & { idempotencyKey?: string },
  rpc?: ProjectSiteLogsRpcClient,
): Promise<ProjectSiteLogDeleteResult> {
  return (await resolveSiteLogsRpc(rpc)).delete({
    ...input,
    idempotencyKey: input.idempotencyKey ?? crypto.randomUUID(),
  });
}

export async function updateProjectSiteLogPhoto(
  input: ProjectSiteLogPhotoUpdateInput & { idempotencyKey?: string },
  rpc?: ProjectSiteLogsRpcClient,
): Promise<ProjectSiteLogPhotoMutateResult> {
  return (await resolveSiteLogsRpc(rpc)).photoUpdate({
    ...input,
    idempotencyKey: input.idempotencyKey ?? crypto.randomUUID(),
  });
}

export async function deleteProjectSiteLogPhoto(
  input: ProjectSiteLogPhotoDeleteInput & { idempotencyKey?: string },
  rpc?: ProjectSiteLogsRpcClient,
): Promise<ProjectSiteLogPhotoDeleteResult> {
  return (await resolveSiteLogsRpc(rpc)).photoDelete({
    ...input,
    idempotencyKey: input.idempotencyKey ?? crypto.randomUUID(),
  });
}

export type AuthenticatedSiteLogApiFetch = (
  path: string,
  init?: RequestInit & { orgSlug?: string | null },
) => Promise<Response>;

async function resolveApiFetch(
  doApiFetch?: AuthenticatedSiteLogApiFetch,
): Promise<AuthenticatedSiteLogApiFetch> {
  if (doApiFetch) return doApiFetch;
  const mod = await import('./http-fetch.ts');
  return mod.apiFetch;
}

/**
 * Uploads a PNG/JPEG/WebP site log photo via multipart POST
 * `/api/projects/:projectId/site-logs/:logId/photos`.
 */
export async function uploadProjectSiteLogPhoto(input: {
  projectId: string;
  siteLogId: string;
  file: File;
  photoKind: ProjectSiteLogPhotoKind;
  caption?: string | null | undefined;
  sortOrder?: number | undefined;
  portalVisible?: boolean | undefined;
  orgSlug?: string | null | undefined;
  doApiFetch?: AuthenticatedSiteLogApiFetch | undefined;
}): Promise<ProjectSiteLogPhotoUploadResult> {
  const checked = validateProjectSiteLogPhotoFile(input.file);
  if (!checked.ok) {
    throw new Error(`PROJECT_SITE_LOG_PHOTO_INVALID:${checked.reason}`);
  }
  const trimmedCaption = (input.caption ?? '').trim();
  if (trimmedCaption.length > PROJECT_SITE_LOG_PHOTO_CAPTION_MAX) {
    throw new Error('PROJECT_SITE_LOG_PHOTO_CAPTION_TOO_LONG');
  }

  const form = new FormData();
  form.append('file', input.file, input.file.name || 'site-log-photo.jpg');
  form.append('photoKind', input.photoKind);
  if (trimmedCaption) {
    form.append('caption', trimmedCaption);
  }
  if (typeof input.sortOrder === 'number' && Number.isInteger(input.sortOrder) && input.sortOrder >= 0) {
    form.append('sortOrder', String(input.sortOrder));
  }
  if (input.portalVisible !== undefined) {
    form.append('portalVisible', input.portalVisible ? 'true' : 'false');
  }

  const fetchImpl = await resolveApiFetch(input.doApiFetch);
  const response = await fetchImpl(projectSiteLogPhotoUploadPath(input.projectId, input.siteLogId), {
    method: 'POST',
    body: form,
    ...(input.orgSlug === undefined ? {} : { orgSlug: input.orgSlug }),
  });
  if (!response.ok) {
    throw await apiErrorFromResponse(response);
  }
  const json: unknown = await response.json();
  return zProjectSiteLogPhotoUploadResult.parse(json);
}

/**
 * Fetches an authenticated site log photo blob via GET
 * `/api/projects/site-logs/photos/:id` and verifies its content type is a safe image MIME.
 */
export async function fetchProjectSiteLogPhotoBlob(input: {
  photoId: string;
  orgSlug?: string | null | undefined;
  signal?: AbortSignal | undefined;
  doApiFetch?: AuthenticatedSiteLogApiFetch | undefined;
}): Promise<Blob> {
  const fetchImpl = await resolveApiFetch(input.doApiFetch);
  const response = await fetchImpl(projectSiteLogPhotoDownloadPath(input.photoId), {
    method: 'GET',
    ...(input.signal ? { signal: input.signal } : {}),
    ...(input.orgSlug === undefined ? {} : { orgSlug: input.orgSlug }),
  });
  if (!response.ok) {
    throw await apiErrorFromResponse(response);
  }
  const headerMime = normalizeMime(response.headers.get('content-type'));
  if (headerMime && (BLOCKED_MIME_SET.has(headerMime) || !isSafeSiteLogPhotoMime(headerMime))) {
    throw new Error('UNSUPPORTED_FILE_TYPE');
  }
  const blob = await response.blob();
  const blobMime = normalizeMime(blob.type);
  if (blobMime && (BLOCKED_MIME_SET.has(blobMime) || !isSafeSiteLogPhotoMime(blobMime))) {
    throw new Error('UNSUPPORTED_FILE_TYPE');
  }
  return blob;
}

// ---------------------------------------------------------------------------
// Public Client Portal Site Log Photo POST-Only Helper (ADR-0062)
// Zero portal tokens in URLs; uses default same-origin credentials (compatible with
// kernel CORS without Access-Control-Allow-Credentials) + x-portal-token +
// optional x-ludy-portal-session header + Referrer-Policy: no-referrer.
// ---------------------------------------------------------------------------

async function readErrorField(res: Response): Promise<{ code?: string; message?: string }> {
  const json: unknown = await res.json().catch(() => null);
  if (!json || typeof json !== 'object') return {};
  const obj = json as Record<string, unknown>;
  return {
    ...(typeof obj.code === 'string' ? { code: obj.code } : {}),
    ...(typeof obj.message === 'string' ? { message: obj.message } : {}),
  };
}

function buildPortalSiteLogHeaders(token: string, sessionToken?: string | null): Record<string, string> {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    [PORTAL_TOKEN_HEADER]: token,
  };
  const resolvedSession = (sessionToken ?? '').trim() || loadPortalSessionToken(token);
  if (resolvedSession) {
    headers[PORTAL_SESSION_HEADER] = resolvedSession;
  }
  return headers;
}

export type PortalSiteLogPhotoResult =
  | { kind: 'ok'; blob: Blob; contentType: string }
  | { kind: 'invalidLink' }
  | { kind: 'otpRequired' }
  | { kind: 'rateLimited' }
  | { kind: 'unsupportedType' }
  | { kind: 'validationError'; code?: string; message: string };

/**
 * Fetches a portal-visible site log photo blob strictly via POST `/api/projects/portal/site-log/photo`
 * with JSON `{ photoId }`, `x-portal-token` header, optional `x-ludy-portal-session` header,
 * and default same-origin credentials (never `credentials: 'include'`).
 */
export async function portalSiteLogPhoto(
  input: {
    token: string;
    photoId: string;
    sessionToken?: string | null | undefined;
    signal?: AbortSignal | undefined;
  },
  doFetch: typeof fetch = fetch,
): Promise<PortalSiteLogPhotoResult> {
  const token = input.token.trim();
  const photoId = input.photoId.trim();
  if (!PROJECT_PORTAL_TOKEN_PATTERN.test(token) || !UUID_RE.test(photoId)) {
    return { kind: 'invalidLink' };
  }
  const parsedBody = zProjectPortalSiteLogPhotoInput.safeParse({ photoId });
  if (!parsedBody.success) {
    return {
      kind: 'validationError',
      code: 'VALIDATION',
      message: parsedBody.error.issues[0]?.message ?? 'Invalid site log photo request',
    };
  }

  const res = await doFetch(apiUrl('/api/projects/portal/site-log/photo'), {
    method: 'POST',
    headers: buildPortalSiteLogHeaders(token, input.sessionToken),
    body: JSON.stringify(parsedBody.data),
    referrerPolicy: 'no-referrer',
    ...(input.signal ? { signal: input.signal } : {}),
  });

  if (res.status === 401) {
    forgetPortalSessionToken(token);
    return { kind: 'otpRequired' };
  }
  if (res.status === 404) {
    return { kind: 'invalidLink' };
  }
  if (res.status === 415) {
    return { kind: 'unsupportedType' };
  }
  if (res.status === 429) {
    return { kind: 'rateLimited' };
  }
  if (res.status === 400 || res.status === 422) {
    const err = await readErrorField(res);
    return {
      kind: 'validationError',
      ...(err.code ? { code: err.code } : {}),
      message: err.message ?? 'Invalid site log photo request',
    };
  }
  if (!res.ok) throw await apiErrorFromResponse(res);

  const headerMime = normalizeMime(res.headers.get('content-type'));
  if (headerMime && (BLOCKED_MIME_SET.has(headerMime) || !isSafeSiteLogPhotoMime(headerMime))) {
    return { kind: 'unsupportedType' };
  }
  const blob = await res.blob();
  const blobMime = normalizeMime(blob.type);
  if (blobMime && (BLOCKED_MIME_SET.has(blobMime) || !isSafeSiteLogPhotoMime(blobMime))) {
    return { kind: 'unsupportedType' };
  }
  return {
    kind: 'ok',
    blob,
    contentType: headerMime || blobMime || 'image/jpeg',
  };
}
