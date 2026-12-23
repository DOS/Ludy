// SPDX-License-Identifier: AGPL-3.0-only
// Projects Wave 38A Slice 2 (#12187): Typed client wrappers, coordinate normalization,
// file validation, authenticated revision upload/blob fetch, and public Client Portal
// POST-only proofing helpers (zero portal tokens in URLs, strict 4-MIME allowlist).
import { Decimal } from '@ludy/l10n-vn';
import {
  PORTAL_SESSION_HEADER,
  PORTAL_TOKEN_HEADER,
  PROJECT_PORTAL_TOKEN_PATTERN,
  PROJECT_PROOF_ALLOWED_MIMES,
  PROJECT_PROOF_AUTHOR_NAME_MAX,
  PROJECT_PROOF_DECISION_NOTE_MAX,
  PROJECT_PROOF_PIN_BODY_MAX,
  PROJECT_PROOF_REVISION_MAX_BYTES,
  PROJECT_PROOF_REVISION_NOTES_MAX,
  PROJECT_PROOF_REVISION_PAGE_COUNT_MAX,
  zProjectPortalProofDecideInput,
  zProjectPortalProofDecideResult,
  zProjectPortalProofFileInput,
  zProjectPortalProofPinCreateInput,
  zProjectPortalProofPinCreateResult,
  zProjectProofRevisionUploadResult,
  type ProjectPortalProofDecideResult,
  type ProjectPortalPublicProofPin,
  type ProjectProofAllowedMime,
  type ProjectProofArchiveInput,
  type ProjectProofArchiveResult,
  type ProjectProofCreateInput,
  type ProjectProofDecideInput,
  type ProjectProofDecision,
  type ProjectProofDetail,
  type ProjectProofGetInput,
  type ProjectProofListInput,
  type ProjectProofListResult,
  type ProjectProofMutateResult,
  type ProjectProofPinCreateInput,
  type ProjectProofPinLinkTaskInput,
  type ProjectProofPinLinkTaskResult,
  type ProjectProofPinMutateResult,
  type ProjectProofPinResolveInput,
  type ProjectProofPinStatus,
  type ProjectProofRevisionUploadResult,
  type ProjectProofStatus,
  type ProjectProofUpdateInput,
} from '@ludy/kernel-contract';
import { apiUrl } from './api-base.ts';
import { apiErrorFromResponse } from './errors.ts';
import { forgetPortalSessionToken, loadPortalSessionToken } from './project-portal.ts';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const PROJECT_PROOF_ALLOWED_EXTENSIONS = [
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.pdf',
] as const;

export const PROJECT_PROOF_ACCEPT_ATTR = PROJECT_PROOF_ALLOWED_EXTENSIONS.join(',');

const ALLOWED_EXT_SET = new Set<string>(PROJECT_PROOF_ALLOWED_EXTENSIONS);
const ALLOWED_MIME_SET = new Set<string>(PROJECT_PROOF_ALLOWED_MIMES);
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

export type ProjectProofFileValidationReason =
  | 'empty'
  | 'tooLarge'
  | 'blockedExtension'
  | 'unsupportedType';

export type ProjectProofFileValidationResult =
  | { ok: true }
  | { ok: false; reason: ProjectProofFileValidationReason };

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
  if (ext === '.pdf') {
    return mime === 'application/x-pdf';
  }
  return false;
}

export function isSafeProofAllowedMime(mime: string | null | undefined): mime is ProjectProofAllowedMime {
  return ALLOWED_MIME_SET.has(normalizeMime(mime));
}

export function isProofImageMime(mime: string | null | undefined): boolean {
  const normalized = normalizeMime(mime);
  return normalized === 'image/png' || normalized === 'image/jpeg' || normalized === 'image/webp';
}

export function isProofPdfMime(mime: string | null | undefined): boolean {
  return normalizeMime(mime) === 'application/pdf';
}

/**
 * Client-side pre-validation matching Wave 38A S1 server enforcement:
 * <= 25 MiB, PNG/JPEG/WebP/PDF only, explicitly rejecting SVG/HTML/XML/JS.
 */
export function validateProjectProofRevisionFile(file: {
  name?: string | null;
  type?: string | null;
  size?: number | null;
}): ProjectProofFileValidationResult {
  if (typeof file.size === 'number' && file.size <= 0) {
    return { ok: false, reason: 'empty' };
  }
  if (typeof file.size === 'number' && file.size > PROJECT_PROOF_REVISION_MAX_BYTES) {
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

/**
 * Normalizes any numeric or string percentage into a bounded 4-decimal string
 * in ['0.0000', '100.0000'] matching zProjectProofPercentCoord.
 */
export function clampPercentToDecimalString(raw: number | string): string {
  const input = typeof raw === 'number' ? String(raw) : raw.trim();
  if (!input) return '0.0000';
  let dec: InstanceType<typeof Decimal>;
  try {
    dec = new Decimal(input);
  } catch {
    return '0.0000';
  }
  if (!dec.isFinite()) return '0.0000';
  if (dec.lt(0)) return '0.0000';
  if (dec.gt(100)) return '100.0000';
  return dec.toFixed(4);
}

/**
 * Converts pointer client coordinates relative to a visual surface bounding rect
 * into normalized 4-decimal percentage strings (0.0000..100.0000).
 */
export function pointerToProofPercentCoords(
  point: { clientX: number; clientY: number },
  rect: { left: number; top: number; width: number; height: number },
): { xPct: string; yPct: string } | null {
  if (!Number.isFinite(rect.width) || !Number.isFinite(rect.height) || rect.width <= 0 || rect.height <= 0) {
    return null;
  }
  if (!Number.isFinite(point.clientX) || !Number.isFinite(point.clientY)) {
    return null;
  }
  const rawX = ((point.clientX - rect.left) / rect.width) * 100;
  const rawY = ((point.clientY - rect.top) / rect.height) * 100;
  return {
    xPct: clampPercentToDecimalString(rawX),
    yPct: clampPercentToDecimalString(rawY),
  };
}

export function proofStatusBadgeVariant(
  status: ProjectProofStatus,
): 'outline' | 'brand' | 'warning' | 'success' | 'secondary' {
  if (status === 'in_review') return 'brand';
  if (status === 'changes_requested') return 'warning';
  if (status === 'approved') return 'success';
  if (status === 'archived') return 'secondary';
  return 'outline';
}

export function proofPinStatusBadgeVariant(
  status: ProjectProofPinStatus,
): 'warning' | 'success' {
  return status === 'resolved' ? 'success' : 'warning';
}

export function projectProofRevisionUploadPath(projectId: string, proofId: string): string {
  return `/api/projects/${encodeURIComponent(projectId)}/proofs/${encodeURIComponent(proofId)}/revisions`;
}

export function projectProofRevisionDownloadPath(revisionId: string): string {
  return `/api/projects/proofs/revisions/${encodeURIComponent(revisionId)}`;
}

// ---------------------------------------------------------------------------
// Authenticated Internal Proofing RPC & File Wrappers
// Dynamically resolve workspace RPC/http-fetch only when called so public portal
// routes importing this module never statically bundle workspace auth chunks.
// ---------------------------------------------------------------------------

export interface ProjectProofsRpcClient {
  list: (input: ProjectProofListInput) => Promise<ProjectProofListResult>;
  get: (input: ProjectProofGetInput) => Promise<ProjectProofDetail>;
  create: (input: ProjectProofCreateInput & { idempotencyKey: string }) => Promise<ProjectProofMutateResult>;
  update: (input: ProjectProofUpdateInput & { idempotencyKey: string }) => Promise<ProjectProofMutateResult>;
  pinCreate: (input: ProjectProofPinCreateInput & { idempotencyKey: string }) => Promise<ProjectProofPinMutateResult>;
  pinResolve: (input: ProjectProofPinResolveInput & { idempotencyKey: string }) => Promise<ProjectProofPinMutateResult>;
  pinLinkTask: (
    input: ProjectProofPinLinkTaskInput & { idempotencyKey: string },
  ) => Promise<ProjectProofPinLinkTaskResult>;
  decide: (input: ProjectProofDecideInput & { idempotencyKey: string }) => Promise<ProjectProofMutateResult>;
  archive: (input: ProjectProofArchiveInput & { idempotencyKey: string }) => Promise<ProjectProofArchiveResult>;
}

async function resolveProofsRpc(rpc?: ProjectProofsRpcClient): Promise<ProjectProofsRpcClient> {
  if (rpc) return rpc;
  const mod = await import('./api.ts');
  return mod.client.projects.proofs as unknown as ProjectProofsRpcClient;
}

export async function listProjectProofs(
  input: ProjectProofListInput,
  rpc?: ProjectProofsRpcClient,
): Promise<ProjectProofListResult> {
  return (await resolveProofsRpc(rpc)).list(input);
}

export async function getProjectProof(
  input: ProjectProofGetInput,
  rpc?: ProjectProofsRpcClient,
): Promise<ProjectProofDetail> {
  return (await resolveProofsRpc(rpc)).get(input);
}

export async function createProjectProof(
  input: ProjectProofCreateInput & { idempotencyKey?: string },
  rpc?: ProjectProofsRpcClient,
): Promise<ProjectProofMutateResult> {
  return (await resolveProofsRpc(rpc)).create({
    ...input,
    idempotencyKey: input.idempotencyKey ?? crypto.randomUUID(),
  });
}

export async function updateProjectProof(
  input: ProjectProofUpdateInput & { idempotencyKey?: string },
  rpc?: ProjectProofsRpcClient,
): Promise<ProjectProofMutateResult> {
  return (await resolveProofsRpc(rpc)).update({
    ...input,
    idempotencyKey: input.idempotencyKey ?? crypto.randomUUID(),
  });
}

export async function createProjectProofPin(
  input: ProjectProofPinCreateInput & { idempotencyKey?: string },
  rpc?: ProjectProofsRpcClient,
): Promise<ProjectProofPinMutateResult> {
  return (await resolveProofsRpc(rpc)).pinCreate({
    ...input,
    idempotencyKey: input.idempotencyKey ?? crypto.randomUUID(),
  });
}

export async function resolveProjectProofPin(
  input: ProjectProofPinResolveInput & { idempotencyKey?: string },
  rpc?: ProjectProofsRpcClient,
): Promise<ProjectProofPinMutateResult> {
  return (await resolveProofsRpc(rpc)).pinResolve({
    ...input,
    idempotencyKey: input.idempotencyKey ?? crypto.randomUUID(),
  });
}

export async function linkProjectProofPinTask(
  input: ProjectProofPinLinkTaskInput & { idempotencyKey?: string },
  rpc?: ProjectProofsRpcClient,
): Promise<ProjectProofPinLinkTaskResult> {
  return (await resolveProofsRpc(rpc)).pinLinkTask({
    ...input,
    idempotencyKey: input.idempotencyKey ?? crypto.randomUUID(),
  });
}

export async function decideProjectProof(
  input: ProjectProofDecideInput & { idempotencyKey?: string },
  rpc?: ProjectProofsRpcClient,
): Promise<ProjectProofMutateResult> {
  return (await resolveProofsRpc(rpc)).decide({
    ...input,
    idempotencyKey: input.idempotencyKey ?? crypto.randomUUID(),
  });
}

export async function archiveProjectProof(
  input: ProjectProofArchiveInput & { idempotencyKey?: string },
  rpc?: ProjectProofsRpcClient,
): Promise<ProjectProofArchiveResult> {
  return (await resolveProofsRpc(rpc)).archive({
    ...input,
    idempotencyKey: input.idempotencyKey ?? crypto.randomUUID(),
  });
}

export type AuthenticatedApiFetch = (
  path: string,
  init?: RequestInit & { orgSlug?: string | null },
) => Promise<Response>;

async function resolveApiFetch(doApiFetch?: AuthenticatedApiFetch): Promise<AuthenticatedApiFetch> {
  if (doApiFetch) return doApiFetch;
  const mod = await import('./http-fetch.ts');
  return mod.apiFetch;
}

/**
 * Uploads a PNG/JPEG/WebP/PDF revision via multipart POST
 * `/api/projects/:projectId/proofs/:proofId/revisions`.
 */
export async function uploadProjectProofRevision(input: {
  projectId: string;
  proofId: string;
  file: File;
  notes?: string | null | undefined;
  orgSlug?: string | null | undefined;
  doApiFetch?: AuthenticatedApiFetch | undefined;
}): Promise<ProjectProofRevisionUploadResult> {
  const checked = validateProjectProofRevisionFile(input.file);
  if (!checked.ok) {
    throw new Error(`PROJECT_PROOF_FILE_INVALID:${checked.reason}`);
  }
  const trimmedNotes = (input.notes ?? '').trim();
  if (trimmedNotes.length > PROJECT_PROOF_REVISION_NOTES_MAX) {
    throw new Error('PROJECT_PROOF_NOTES_TOO_LONG');
  }
  const form = new FormData();
  form.append('file', input.file, input.file.name || 'proof-revision');
  if (trimmedNotes) {
    form.append('notes', trimmedNotes);
  }
  const fetchImpl = await resolveApiFetch(input.doApiFetch);
  const response = await fetchImpl(projectProofRevisionUploadPath(input.projectId, input.proofId), {
    method: 'POST',
    body: form,
    ...(input.orgSlug === undefined ? {} : { orgSlug: input.orgSlug }),
  });
  if (!response.ok) {
    throw await apiErrorFromResponse(response);
  }
  const json: unknown = await response.json();
  return zProjectProofRevisionUploadResult.parse(json);
}

/**
 * Fetches an authenticated proof revision blob via GET
 * `/api/projects/proofs/revisions/:id` and verifies its content type is safe.
 */
export async function fetchProjectProofRevisionBlob(input: {
  revisionId: string;
  orgSlug?: string | null | undefined;
  signal?: AbortSignal | undefined;
  doApiFetch?: AuthenticatedApiFetch | undefined;
}): Promise<Blob> {
  const fetchImpl = await resolveApiFetch(input.doApiFetch);
  const response = await fetchImpl(projectProofRevisionDownloadPath(input.revisionId), {
    method: 'GET',
    ...(input.signal ? { signal: input.signal } : {}),
    ...(input.orgSlug === undefined ? {} : { orgSlug: input.orgSlug }),
  });
  if (!response.ok) {
    throw await apiErrorFromResponse(response);
  }
  const headerMime = normalizeMime(response.headers.get('content-type'));
  if (headerMime && BLOCKED_MIME_SET.has(headerMime)) {
    throw new Error('UNSUPPORTED_FILE_TYPE');
  }
  const blob = await response.blob();
  if (blob.type && BLOCKED_MIME_SET.has(normalizeMime(blob.type))) {
    throw new Error('UNSUPPORTED_FILE_TYPE');
  }
  return blob;
}

// ---------------------------------------------------------------------------
// Public Client Portal Proofing POST-Only Helpers (ADR-0062)
// Zero portal tokens in URLs; credentials: 'include' for HttpOnly session cookie
// + optional split-origin x-ludy-portal-session header + Referrer-Policy: no-referrer.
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

function buildPortalProofHeaders(token: string, sessionToken?: string | null): Record<string, string> {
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

export type PortalProofFileResult =
  | { kind: 'ok'; blob: Blob; contentType: string }
  | { kind: 'invalidLink' }
  | { kind: 'otpRequired' }
  | { kind: 'rateLimited' }
  | { kind: 'unsupportedType' }
  | { kind: 'validationError'; code?: string; message: string };

/**
 * Fetches a portal-visible proof revision blob strictly via POST `/api/projects/portal/proof/file`
 * with `{ token, revisionId }` in JSON body, `credentials: 'include'`, and zero tokens in URLs.
 */
export async function portalProofFile(
  input: {
    token: string;
    revisionId: string;
    sessionToken?: string | null | undefined;
    signal?: AbortSignal | undefined;
  },
  doFetch: typeof fetch = fetch,
): Promise<PortalProofFileResult> {
  const token = input.token.trim();
  const revisionId = input.revisionId.trim();
  if (!PROJECT_PORTAL_TOKEN_PATTERN.test(token) || !UUID_RE.test(revisionId)) {
    return { kind: 'invalidLink' };
  }
  const parsedBody = zProjectPortalProofFileInput.safeParse({ token, revisionId });
  if (!parsedBody.success) {
    return {
      kind: 'validationError',
      code: 'VALIDATION',
      message: parsedBody.error.issues[0]?.message ?? 'Invalid proof file request',
    };
  }

  const res = await doFetch(apiUrl('/api/projects/portal/proof/file'), {
    method: 'POST',
    credentials: 'include',
    headers: buildPortalProofHeaders(token, input.sessionToken),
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
      message: err.message ?? 'Invalid proof file request',
    };
  }
  if (!res.ok) throw await apiErrorFromResponse(res);

  const headerMime = normalizeMime(res.headers.get('content-type'));
  if (headerMime && !isSafeProofAllowedMime(headerMime)) {
    return { kind: 'unsupportedType' };
  }
  const blob = await res.blob();
  const blobMime = normalizeMime(blob.type);
  if (blobMime && BLOCKED_MIME_SET.has(blobMime)) {
    return { kind: 'unsupportedType' };
  }
  return {
    kind: 'ok',
    blob,
    contentType: headerMime || blobMime || 'application/octet-stream',
  };
}

export type PortalProofPinCreateActionResult =
  | { kind: 'ok'; pin: ProjectPortalPublicProofPin }
  | { kind: 'invalidLink' }
  | { kind: 'otpRequired' }
  | { kind: 'disabled' }
  | { kind: 'alreadyApproved'; code?: string; message: string }
  | { kind: 'limitReached'; code?: string; message: string }
  | { kind: 'rateLimited' }
  | { kind: 'validationError'; code?: string; message: string };

/**
 * Places a numbered client markup pin strictly via POST `/api/projects/portal/proof/pin`.
 */
export async function portalProofPinCreate(
  input: {
    token: string;
    proofId: string;
    revisionId: string;
    pageNo: number;
    xPct: string;
    yPct: string;
    body: string;
    authorName: string;
    sessionToken?: string | null | undefined;
  },
  doFetch: typeof fetch = fetch,
): Promise<PortalProofPinCreateActionResult> {
  const token = input.token.trim();
  const proofId = input.proofId.trim();
  const revisionId = input.revisionId.trim();
  if (!PROJECT_PORTAL_TOKEN_PATTERN.test(token) || !UUID_RE.test(proofId) || !UUID_RE.test(revisionId)) {
    return { kind: 'invalidLink' };
  }

  const trimmedBody = input.body.trim();
  const trimmedAuthor = input.authorName.trim();
  if (
    !trimmedBody ||
    trimmedBody.length > PROJECT_PROOF_PIN_BODY_MAX ||
    !trimmedAuthor ||
    trimmedAuthor.length > PROJECT_PROOF_AUTHOR_NAME_MAX ||
    !Number.isInteger(input.pageNo) ||
    input.pageNo < 1 ||
    input.pageNo > PROJECT_PROOF_REVISION_PAGE_COUNT_MAX
  ) {
    return { kind: 'validationError', code: 'VALIDATION', message: 'Invalid markup pin input' };
  }

  const parsedPayload = zProjectPortalProofPinCreateInput.safeParse({
    token,
    proofId,
    revisionId,
    pageNo: input.pageNo,
    xPct: clampPercentToDecimalString(input.xPct),
    yPct: clampPercentToDecimalString(input.yPct),
    body: trimmedBody,
    authorName: trimmedAuthor,
  });
  if (!parsedPayload.success) {
    return {
      kind: 'validationError',
      code: 'VALIDATION',
      message: parsedPayload.error.issues[0]?.message ?? 'Invalid markup pin input',
    };
  }

  const res = await doFetch(apiUrl('/api/projects/portal/proof/pin'), {
    method: 'POST',
    credentials: 'include',
    headers: buildPortalProofHeaders(token, input.sessionToken),
    body: JSON.stringify(parsedPayload.data),
    referrerPolicy: 'no-referrer',
  });

  if (res.status === 401) {
    forgetPortalSessionToken(token);
    return { kind: 'otpRequired' };
  }
  if (res.status === 403) {
    return { kind: 'disabled' };
  }
  if (res.status === 404) {
    return { kind: 'invalidLink' };
  }
  if (res.status === 409) {
    const err = await readErrorField(res);
    return {
      kind: 'alreadyApproved',
      ...(err.code ? { code: err.code } : {}),
      message: err.message ?? 'This proof has already been approved',
    };
  }
  if (res.status === 429) {
    return { kind: 'rateLimited' };
  }
  if (res.status === 400 || res.status === 422) {
    const err = await readErrorField(res);
    if (err.code === 'PROJECT_PROOF_PINS_MAX') {
      return {
        kind: 'limitReached',
        code: err.code,
        message: err.message ?? 'Pin limit reached for this proof',
      };
    }
    return {
      kind: 'validationError',
      ...(err.code ? { code: err.code } : {}),
      message: err.message ?? 'Invalid markup pin input',
    };
  }
  if (!res.ok) throw await apiErrorFromResponse(res);

  const json: unknown = await res.json().catch(() => null);
  const parsed = zProjectPortalProofPinCreateResult.safeParse(json);
  if (!parsed.success) {
    return { kind: 'validationError', message: 'Invalid markup pin response' };
  }
  return { kind: 'ok', pin: parsed.data.pin };
}

export type PortalProofDecideActionResult =
  | { kind: 'ok'; proof: ProjectPortalProofDecideResult['proof'] }
  | { kind: 'invalidLink' }
  | { kind: 'otpRequired' }
  | { kind: 'disabled' }
  | { kind: 'alreadyApproved'; code?: string; message: string }
  | { kind: 'staleRevision'; code?: string; message: string }
  | { kind: 'rateLimited' }
  | { kind: 'validationError'; code?: string; message: string };

/**
 * Records a 1-click client Approve or Request Changes decision strictly via
 * POST `/api/projects/portal/proof/decide`.
 */
export async function portalProofDecide(
  input: {
    token: string;
    proofId: string;
    revisionId: string;
    decision: ProjectProofDecision;
    decidedByName: string;
    decisionNote?: string | null | undefined;
    sessionToken?: string | null | undefined;
  },
  doFetch: typeof fetch = fetch,
): Promise<PortalProofDecideActionResult> {
  const token = input.token.trim();
  const proofId = input.proofId.trim();
  const revisionId = input.revisionId.trim();
  if (!PROJECT_PORTAL_TOKEN_PATTERN.test(token) || !UUID_RE.test(proofId) || !UUID_RE.test(revisionId)) {
    return { kind: 'invalidLink' };
  }

  const trimmedName = input.decidedByName.trim();
  if (!trimmedName || trimmedName.length > PROJECT_PROOF_AUTHOR_NAME_MAX) {
    return { kind: 'validationError', code: 'VALIDATION', message: 'Invalid signer name' };
  }
  const trimmedNote = (input.decisionNote ?? '').trim();
  if (trimmedNote.length > PROJECT_PROOF_DECISION_NOTE_MAX) {
    return { kind: 'validationError', code: 'VALIDATION', message: 'Decision note is too long' };
  }

  const parsedPayload = zProjectPortalProofDecideInput.safeParse({
    token,
    proofId,
    revisionId,
    decision: input.decision,
    decidedByName: trimmedName,
    ...(trimmedNote ? { decisionNote: trimmedNote } : {}),
  });
  if (!parsedPayload.success) {
    return {
      kind: 'validationError',
      code: 'VALIDATION',
      message: parsedPayload.error.issues[0]?.message ?? 'Invalid proof decision input',
    };
  }

  const res = await doFetch(apiUrl('/api/projects/portal/proof/decide'), {
    method: 'POST',
    credentials: 'include',
    headers: buildPortalProofHeaders(token, input.sessionToken),
    body: JSON.stringify(parsedPayload.data),
    referrerPolicy: 'no-referrer',
  });

  if (res.status === 401) {
    forgetPortalSessionToken(token);
    return { kind: 'otpRequired' };
  }
  if (res.status === 403) {
    return { kind: 'disabled' };
  }
  if (res.status === 404) {
    return { kind: 'invalidLink' };
  }
  if (res.status === 409) {
    const err = await readErrorField(res);
    if (err.code === 'PROJECT_PROOF_REVISION_STALE') {
      return {
        kind: 'staleRevision',
        code: err.code,
        message: err.message ?? 'A newer revision has been uploaded',
      };
    }
    return {
      kind: 'alreadyApproved',
      ...(err.code ? { code: err.code } : {}),
      message: err.message ?? 'This proof has already been approved',
    };
  }
  if (res.status === 429) {
    return { kind: 'rateLimited' };
  }
  if (res.status === 400 || res.status === 422) {
    const err = await readErrorField(res);
    return {
      kind: 'validationError',
      ...(err.code ? { code: err.code } : {}),
      message: err.message ?? 'Invalid proof decision input',
    };
  }
  if (!res.ok) throw await apiErrorFromResponse(res);

  const json: unknown = await res.json().catch(() => null);
  const parsed = zProjectPortalProofDecideResult.safeParse(json);
  if (!parsed.success) {
    return { kind: 'validationError', message: 'Invalid proof decision response' };
  }
  return { kind: 'ok', proof: parsed.data.proof };
}
