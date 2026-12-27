// SPDX-License-Identifier: AGPL-3.0-only
// Projects Wave 42B Slice 2 (#12776): Typed oRPC wrappers, authenticated multipart photo
// upload & verified blob download helpers, client-side file pre-validation, RBAC/lifecycle
// guards, optimistic-concurrency error helpers, and open-critical handover gate utilities
// for Project Punch List, Site Photo Verification & Client Handover Studio.
import {
  PROJECT_HANDOVER_LIST_LIMIT_MAX,
  PROJECT_PUNCH_ITEM_LIST_LIMIT_MAX,
  PROJECT_PUNCH_ITEM_PHOTO_ALLOWED_MIMES,
  PROJECT_PUNCH_ITEM_PHOTO_CAPTION_MAX,
  PROJECT_PUNCH_ITEM_PHOTO_MAX_BYTES,
  PROJECT_PUNCH_ITEM_PHOTOS_MAX_PER_ITEM,
  zProjectPunchItemPhotoMutateResult,
  type ProjectHandoverCreateInput,
  type ProjectHandoverDeleteInput,
  type ProjectHandoverDeleteResult,
  type ProjectHandoverDetail,
  type ProjectHandoverGetInput,
  type ProjectHandoverListInput,
  type ProjectHandoverListResult,
  type ProjectHandoverMarkReadyInput,
  type ProjectHandoverMutateResult,
  type ProjectHandoverSignInput,
  type ProjectHandoverStatusContract,
  type ProjectHandoverUpdateInput,
  type ProjectHandoverView,
  type ProjectHandoverVoidInput,
  type ProjectPunchItemCreateInput,
  type ProjectPunchItemDeleteInput,
  type ProjectPunchItemDeleteResult,
  type ProjectPunchItemDetail,
  type ProjectPunchItemGetInput,
  type ProjectPunchItemListInput,
  type ProjectPunchItemListResult,
  type ProjectPunchItemMutateResult,
  type ProjectPunchItemPhotoAllowedMime,
  type ProjectPunchItemPhotoDeleteInput,
  type ProjectPunchItemPhotoDeleteResult,
  type ProjectPunchItemPhotoItem,
  type ProjectPunchItemPhotoKindContract,
  type ProjectPunchItemPhotoMutateResult,
  type ProjectPunchItemSeverityContract,
  type ProjectPunchItemStatusContract,
  type ProjectPunchItemTransitionInput,
  type ProjectPunchItemUpdateInput,
  type ProjectPunchItemView,
  type ProjectPunchListSummary,
  type ProjectPunchListSummaryInput,
  type ProjectPunchListSummaryResult,
  type ProjectStatus,
} from '@ludy/kernel-contract';
import { apiErrorFromResponse, retryWhileBusy } from './errors.ts';

export const PROJECT_PUNCH_ITEM_DEFAULT_LIMIT = PROJECT_PUNCH_ITEM_LIST_LIMIT_MAX;
export const PROJECT_HANDOVER_DEFAULT_LIMIT = PROJECT_HANDOVER_LIST_LIMIT_MAX;

export const PROJECT_PUNCH_ITEM_PHOTO_ALLOWED_EXTENSIONS = [
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
] as const;

export const PROJECT_PUNCH_ITEM_PHOTO_ACCEPT_ATTR =
  PROJECT_PUNCH_ITEM_PHOTO_ALLOWED_EXTENSIONS.join(',');

const ALLOWED_EXT_SET = new Set<string>(PROJECT_PUNCH_ITEM_PHOTO_ALLOWED_EXTENSIONS);
const ALLOWED_MIME_SET = new Set<string>(PROJECT_PUNCH_ITEM_PHOTO_ALLOWED_MIMES);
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

// Mirrors backend ALLOWED_PUNCH_TRANSITIONS in modules/projects/src/punch-handover.ts.
export const ALLOWED_PUNCH_ITEM_TRANSITIONS: Readonly<
  Record<ProjectPunchItemStatusContract, readonly ProjectPunchItemStatusContract[]>
> = {
  open: ['in_progress', 'ready_for_verify', 'waived'],
  in_progress: ['open', 'ready_for_verify', 'waived'],
  ready_for_verify: ['in_progress', 'verified', 'waived'],
  verified: ['open'],
  waived: ['open'],
};

export type ProjectPunchPhotoValidationReason =
  | 'empty'
  | 'tooLarge'
  | 'blockedExtension'
  | 'unsupportedType';

export type ProjectPunchPhotoValidationResult =
  | { ok: true }
  | { ok: false; reason: ProjectPunchPhotoValidationReason };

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

export function isSafePunchPhotoMime(
  mime: string | null | undefined,
): mime is ProjectPunchItemPhotoAllowedMime {
  return ALLOWED_MIME_SET.has(normalizeMime(mime));
}

/**
 * Client-side pre-validation matching Wave 42B S1 server enforcement:
 * <= 10 MiB, JPEG/PNG/WebP only, explicitly rejecting SVG/HTML/XML/JS.
 */
export function validateProjectPunchPhotoFile(file: {
  name?: string | null;
  type?: string | null;
  size?: number | null;
}): ProjectPunchPhotoValidationResult {
  if (typeof file.size === 'number' && file.size <= 0) {
    return { ok: false, reason: 'empty' };
  }
  if (typeof file.size === 'number' && file.size > PROJECT_PUNCH_ITEM_PHOTO_MAX_BYTES) {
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

// ---------------------------------------------------------------------------
// Badge Variants
// ---------------------------------------------------------------------------

export function punchStatusBadgeVariant(
  status: ProjectPunchItemStatusContract,
): 'destructive' | 'warning' | 'brand' | 'success' | 'outline' {
  if (status === 'open') return 'destructive';
  if (status === 'in_progress') return 'warning';
  if (status === 'ready_for_verify') return 'brand';
  if (status === 'verified') return 'success';
  return 'outline';
}

export function punchSeverityBadgeVariant(
  severity: ProjectPunchItemSeverityContract,
): 'destructive' | 'warning' | 'secondary' {
  if (severity === 'critical') return 'destructive';
  if (severity === 'major') return 'warning';
  return 'secondary';
}

export function punchPhotoKindBadgeVariant(
  kind: ProjectPunchItemPhotoKindContract,
): 'secondary' | 'brand' | 'success' {
  if (kind === 'before') return 'secondary';
  if (kind === 'after') return 'brand';
  return 'success';
}

export function handoverStatusBadgeVariant(
  status: ProjectHandoverStatusContract,
): 'outline' | 'brand' | 'success' | 'destructive' {
  if (status === 'ready') return 'brand';
  if (status === 'signed') return 'success';
  if (status === 'voided') return 'destructive';
  return 'outline';
}

// ---------------------------------------------------------------------------
// RBAC & Lifecycle Guards (1:1 parity with modules/projects/src/punch-handover.ts)
// ---------------------------------------------------------------------------

export function canMutatePunchItems(canWrite: boolean, projectStatus: ProjectStatus): boolean {
  return canWrite === true && projectStatus !== 'archived';
}

export function canManagePunchHandover(canManage: boolean, projectStatus: ProjectStatus): boolean {
  return canManage === true && projectStatus !== 'archived';
}

export function isPunchItemLocked(item: Pick<ProjectPunchItemView, 'status'>): boolean {
  return item.status === 'verified' || item.status === 'waived';
}

export function canEditPunchItem(
  item: Pick<ProjectPunchItemView, 'status'>,
  opts: { canWrite: boolean; projectStatus: ProjectStatus },
): boolean {
  return canMutatePunchItems(opts.canWrite, opts.projectStatus) && !isPunchItemLocked(item);
}

export function canDowngradeCriticalSeverity(
  item: Pick<ProjectPunchItemView, 'severity'>,
  opts: { canManage: boolean; projectStatus: ProjectStatus },
): boolean {
  return item.severity !== 'critical' || canManagePunchHandover(opts.canManage, opts.projectStatus);
}

export function punchTransitionRequiresManager(
  fromStatus: ProjectPunchItemStatusContract,
  toStatus: ProjectPunchItemStatusContract,
): boolean {
  return (
    toStatus === 'verified' ||
    toStatus === 'waived' ||
    fromStatus === 'verified' ||
    fromStatus === 'waived'
  );
}

export function allowedPunchTransitionsForRole(
  currentStatus: ProjectPunchItemStatusContract,
  opts: { canWrite: boolean; canManage: boolean; projectStatus: ProjectStatus },
): ProjectPunchItemStatusContract[] {
  if (!canMutatePunchItems(opts.canWrite, opts.projectStatus)) return [];
  const canManageActive = canManagePunchHandover(opts.canManage, opts.projectStatus);
  return ALLOWED_PUNCH_ITEM_TRANSITIONS[currentStatus].filter(
    (next) => !punchTransitionRequiresManager(currentStatus, next) || canManageActive,
  );
}

// Web UI intentionally restricts punch item deletion to project managers (the server
// additionally permits creator self-delete of non-critical, non-waived items when all
// attached photos also belong to them).
export function canDeletePunchItem(
  item: Pick<ProjectPunchItemView, 'status'>,
  opts: { canManage: boolean; projectStatus: ProjectStatus },
): boolean {
  return canManagePunchHandover(opts.canManage, opts.projectStatus) && item.status !== 'verified';
}

export function canUploadPunchPhoto(
  item: Pick<ProjectPunchItemView, 'status'>,
  photoCount: number,
  opts: { canWrite: boolean; projectStatus: ProjectStatus },
): boolean {
  return (
    canEditPunchItem(item, opts) &&
    photoCount < PROJECT_PUNCH_ITEM_PHOTOS_MAX_PER_ITEM
  );
}

export function canDeletePunchPhoto(
  item: Pick<ProjectPunchItemView, 'status'>,
  photo: Pick<ProjectPunchItemPhotoItem, 'createdBy'>,
  opts: {
    canWrite: boolean;
    canManage: boolean;
    currentUserId?: string | null | undefined;
    projectStatus: ProjectStatus;
  },
): boolean {
  if (!canEditPunchItem(item, opts)) return false;
  if (canManagePunchHandover(opts.canManage, opts.projectStatus)) return true;
  return Boolean(opts.currentUserId) && photo.createdBy === opts.currentUserId;
}

export function isHandoverSignedImmutable(
  handover: Pick<ProjectHandoverView, 'status'>,
): boolean {
  return handover.status === 'signed';
}

export function canEditHandover(
  handover: Pick<ProjectHandoverView, 'status'>,
  canManageActive: boolean,
): boolean {
  return canManageActive && (handover.status === 'draft' || handover.status === 'ready');
}

export function canMarkHandoverReady(
  handover: Pick<ProjectHandoverView, 'status'>,
  canManageActive: boolean,
): boolean {
  return canManageActive && handover.status === 'draft';
}

export function canSignHandover(
  handover: Pick<ProjectHandoverView, 'status'>,
  canManageActive: boolean,
): boolean {
  return canManageActive && handover.status === 'ready';
}

export function canVoidHandover(
  handover: Pick<ProjectHandoverView, 'status'>,
  canManageActive: boolean,
): boolean {
  return canManageActive && (handover.status === 'draft' || handover.status === 'ready');
}

export function canDeleteHandover(
  handover: Pick<ProjectHandoverView, 'status'>,
  canManageActive: boolean,
): boolean {
  return canManageActive && handover.status === 'draft';
}

export function requiresOpenCriticalAck(
  summary: Pick<ProjectPunchListSummary, 'openCriticalCount'> | null | undefined,
): boolean {
  return (summary?.openCriticalCount ?? 0) > 0;
}

/**
 * Filters punch items by case-insensitive location text client-side when a location
 * filter is provided in addition to server-side query filters.
 */
export function filterPunchItemsByLocation<T extends Pick<ProjectPunchItemView, 'location'>>(
  items: readonly T[],
  locationFilter: string,
): T[] {
  const needle = locationFilter.trim().toLowerCase();
  if (!needle) return [...items];
  return items.filter((item) => item.location.toLowerCase().includes(needle));
}

export function countTotalPunchPhotos(
  items: readonly Pick<ProjectPunchItemView, 'photoCount'>[],
): number {
  let total = 0;
  for (const item of items) {
    total += Math.max(0, item.photoCount);
  }
  return total;
}

// ---------------------------------------------------------------------------
// Error Code Extractors
// ---------------------------------------------------------------------------

export function extractPunchHandoverErrorCode(err: unknown): string | null {
  if (!err || typeof err !== 'object') return null;
  const e = err as { code?: unknown; data?: { code?: unknown } };
  if (typeof e.data?.code === 'string' && e.data.code) return e.data.code;
  if (typeof e.code === 'string' && e.code) return e.code;
  return null;
}

export function isPunchItemStaleError(err: unknown): boolean {
  return extractPunchHandoverErrorCode(err) === 'PROJECT_PUNCH_ITEM_STALE';
}

export function isHandoverStaleError(err: unknown): boolean {
  return extractPunchHandoverErrorCode(err) === 'PROJECT_HANDOVER_STALE';
}

export function isOpenCriticalHandoverError(err: unknown): boolean {
  return extractPunchHandoverErrorCode(err) === 'PROJECT_HANDOVER_OPEN_CRITICAL_PUNCH_ITEMS';
}

export function isHandoverSignedImmutableError(err: unknown): boolean {
  return extractPunchHandoverErrorCode(err) === 'PROJECT_HANDOVER_SIGNED_IMMUTABLE';
}

export function isPunchItemLockedError(err: unknown): boolean {
  return extractPunchHandoverErrorCode(err) === 'PROJECT_PUNCH_ITEM_LOCKED';
}

export function isPunchItemCodeExistsError(err: unknown): boolean {
  return extractPunchHandoverErrorCode(err) === 'PROJECT_PUNCH_ITEM_CODE_EXISTS';
}

export function isHandoverNumberExistsError(err: unknown): boolean {
  return extractPunchHandoverErrorCode(err) === 'PROJECT_HANDOVER_NUMBER_EXISTS';
}

export function isPunchPhotoLimitError(err: unknown): boolean {
  return extractPunchHandoverErrorCode(err) === 'PROJECT_PUNCH_ITEM_PHOTO_LIMIT';
}

export function isInvalidSignEnvelopeError(err: unknown): boolean {
  const code = extractPunchHandoverErrorCode(err);
  return (
    code === 'PROJECT_HANDOVER_SIGN_ENVELOPE_INVALID' ||
    code === 'PROJECT_HANDOVER_SIGN_ENVELOPE_NOT_FOUND' ||
    code === 'PROJECT_HANDOVER_PRIVATE_ESIGN_FORBIDDEN'
  );
}

// ---------------------------------------------------------------------------
// Photo HTTP Paths & Authenticated Upload / Download Helpers
// ---------------------------------------------------------------------------

export function projectPunchPhotoUploadPath(projectId: string, itemId: string): string {
  return `/api/projects/${encodeURIComponent(projectId)}/punch-items/${encodeURIComponent(itemId)}/photos`;
}

export function projectPunchPhotoDownloadPath(photoId: string): string {
  return `/api/projects/punch-items/photos/${encodeURIComponent(photoId)}`;
}

export type AuthenticatedPunchPhotoApiFetch = (
  path: string,
  init?: RequestInit & { orgSlug?: string | null },
) => Promise<Response>;

async function resolveApiFetch(
  doApiFetch?: AuthenticatedPunchPhotoApiFetch,
): Promise<AuthenticatedPunchPhotoApiFetch> {
  if (doApiFetch) return doApiFetch;
  const mod = await import('./http-fetch.ts');
  return mod.apiFetch;
}

/**
 * Uploads a JPEG/PNG/WebP site verification photo via multipart POST
 * `/api/projects/:projectId/punch-items/:itemId/photos`.
 * Uses authenticated `apiFetch` with org & CSRF headers matching existing attachment uploads.
 */
export async function uploadProjectPunchPhoto(input: {
  projectId: string;
  punchItemId: string;
  file: File;
  kind: ProjectPunchItemPhotoKindContract;
  caption?: string | null | undefined;
  orgSlug?: string | null | undefined;
  doApiFetch?: AuthenticatedPunchPhotoApiFetch | undefined;
}): Promise<ProjectPunchItemPhotoMutateResult> {
  const checked = validateProjectPunchPhotoFile(input.file);
  if (!checked.ok) {
    throw new Error(`PROJECT_PUNCH_ITEM_PHOTO_INVALID:${checked.reason}`);
  }
  const trimmedCaption = (input.caption ?? '').trim();
  if (trimmedCaption.length > PROJECT_PUNCH_ITEM_PHOTO_CAPTION_MAX) {
    throw new Error('PROJECT_PUNCH_ITEM_PHOTO_CAPTION_TOO_LONG');
  }

  const form = new FormData();
  form.append('file', input.file, input.file.name || 'punch-photo.jpg');
  form.append('kind', input.kind);
  if (trimmedCaption) {
    form.append('caption', trimmedCaption);
  }

  const fetchImpl = await resolveApiFetch(input.doApiFetch);
  const response = await retryWhileBusy(async () => {
    const res = await fetchImpl(
      projectPunchPhotoUploadPath(input.projectId, input.punchItemId),
      {
        method: 'POST',
        body: form,
        ...(input.orgSlug === undefined ? {} : { orgSlug: input.orgSlug }),
      },
    );
    if (!res.ok) {
      throw await apiErrorFromResponse(res);
    }
    return res;
  });
  const json: unknown = await response.json();
  return zProjectPunchItemPhotoMutateResult.parse(json);
}

/**
 * Fetches an authenticated punch item verification photo blob via GET
 * `/api/projects/punch-items/photos/:id` and verifies its MIME is a safe image type.
 */
export async function fetchProjectPunchPhotoBlob(input: {
  photoId: string;
  orgSlug?: string | null | undefined;
  signal?: AbortSignal | undefined;
  doApiFetch?: AuthenticatedPunchPhotoApiFetch | undefined;
}): Promise<Blob> {
  const fetchImpl = await resolveApiFetch(input.doApiFetch);
  const response = await fetchImpl(projectPunchPhotoDownloadPath(input.photoId), {
    method: 'GET',
    ...(input.signal ? { signal: input.signal } : {}),
    ...(input.orgSlug === undefined ? {} : { orgSlug: input.orgSlug }),
  });
  if (!response.ok) {
    throw await apiErrorFromResponse(response);
  }
  const headerMime = normalizeMime(response.headers.get('content-type'));
  if (!headerMime || BLOCKED_MIME_SET.has(headerMime) || !isSafePunchPhotoMime(headerMime)) {
    throw new Error('UNSUPPORTED_FILE_TYPE');
  }
  const blob = await response.blob();
  const blobMime = normalizeMime(blob.type);
  if (blobMime && (BLOCKED_MIME_SET.has(blobMime) || !isSafePunchPhotoMime(blobMime))) {
    throw new Error('UNSUPPORTED_FILE_TYPE');
  }
  return blob;
}

// ---------------------------------------------------------------------------
// Typed oRPC Wrappers for projects.punchItems.* and projects.handovers.*
// ---------------------------------------------------------------------------

export interface ProjectPunchItemsRpcClient {
  list: (input: ProjectPunchItemListInput) => Promise<ProjectPunchItemListResult>;
  get: (input: ProjectPunchItemGetInput) => Promise<ProjectPunchItemDetail>;
  summary: (input: ProjectPunchListSummaryInput) => Promise<ProjectPunchListSummaryResult>;
  create: (
    input: ProjectPunchItemCreateInput & { idempotencyKey: string },
  ) => Promise<ProjectPunchItemMutateResult>;
  update: (
    input: ProjectPunchItemUpdateInput & { idempotencyKey: string },
  ) => Promise<ProjectPunchItemMutateResult>;
  transition: (
    input: ProjectPunchItemTransitionInput & { idempotencyKey: string },
  ) => Promise<ProjectPunchItemMutateResult>;
  delete: (
    input: ProjectPunchItemDeleteInput & { idempotencyKey: string },
  ) => Promise<ProjectPunchItemDeleteResult>;
  deletePhoto: (
    input: ProjectPunchItemPhotoDeleteInput & { idempotencyKey: string },
  ) => Promise<ProjectPunchItemPhotoDeleteResult>;
}

export interface ProjectHandoversRpcClient {
  list: (input: ProjectHandoverListInput) => Promise<ProjectHandoverListResult>;
  get: (input: ProjectHandoverGetInput) => Promise<ProjectHandoverDetail>;
  create: (
    input: ProjectHandoverCreateInput & { idempotencyKey: string },
  ) => Promise<ProjectHandoverMutateResult>;
  update: (
    input: ProjectHandoverUpdateInput & { idempotencyKey: string },
  ) => Promise<ProjectHandoverMutateResult>;
  markReady: (
    input: ProjectHandoverMarkReadyInput & { idempotencyKey: string },
  ) => Promise<ProjectHandoverMutateResult>;
  sign: (
    input: ProjectHandoverSignInput & { idempotencyKey: string },
  ) => Promise<ProjectHandoverMutateResult>;
  void: (
    input: ProjectHandoverVoidInput & { idempotencyKey: string },
  ) => Promise<ProjectHandoverMutateResult>;
  delete: (
    input: ProjectHandoverDeleteInput & { idempotencyKey: string },
  ) => Promise<ProjectHandoverDeleteResult>;
}

async function resolvePunchItemsRpc(
  rpc?: ProjectPunchItemsRpcClient,
): Promise<ProjectPunchItemsRpcClient> {
  if (rpc) return rpc;
  const mod = await import('./api.ts');
  return mod.client.projects.punchItems as unknown as ProjectPunchItemsRpcClient;
}

async function resolveHandoversRpc(
  rpc?: ProjectHandoversRpcClient,
): Promise<ProjectHandoversRpcClient> {
  if (rpc) return rpc;
  const mod = await import('./api.ts');
  return mod.client.projects.handovers as unknown as ProjectHandoversRpcClient;
}

export async function listProjectPunchItems(
  input: ProjectPunchItemListInput,
  rpc?: ProjectPunchItemsRpcClient,
): Promise<ProjectPunchItemListResult> {
  return (await resolvePunchItemsRpc(rpc)).list(input);
}

export async function getProjectPunchItem(
  input: ProjectPunchItemGetInput,
  rpc?: ProjectPunchItemsRpcClient,
): Promise<ProjectPunchItemDetail> {
  return (await resolvePunchItemsRpc(rpc)).get(input);
}

export async function getProjectPunchListSummary(
  input: ProjectPunchListSummaryInput,
  rpc?: ProjectPunchItemsRpcClient,
): Promise<ProjectPunchListSummaryResult> {
  return (await resolvePunchItemsRpc(rpc)).summary(input);
}

export async function createProjectPunchItem(
  input: ProjectPunchItemCreateInput & { idempotencyKey?: string | undefined },
  rpc?: ProjectPunchItemsRpcClient,
): Promise<ProjectPunchItemMutateResult> {
  return (await resolvePunchItemsRpc(rpc)).create({
    ...input,
    idempotencyKey: input.idempotencyKey ?? crypto.randomUUID(),
  });
}

export async function updateProjectPunchItem(
  input: ProjectPunchItemUpdateInput & { idempotencyKey?: string | undefined },
  rpc?: ProjectPunchItemsRpcClient,
): Promise<ProjectPunchItemMutateResult> {
  return (await resolvePunchItemsRpc(rpc)).update({
    ...input,
    idempotencyKey: input.idempotencyKey ?? crypto.randomUUID(),
  });
}

export async function transitionProjectPunchItem(
  input: ProjectPunchItemTransitionInput & { idempotencyKey?: string | undefined },
  rpc?: ProjectPunchItemsRpcClient,
): Promise<ProjectPunchItemMutateResult> {
  return (await resolvePunchItemsRpc(rpc)).transition({
    ...input,
    idempotencyKey: input.idempotencyKey ?? crypto.randomUUID(),
  });
}

export async function deleteProjectPunchItem(
  input: ProjectPunchItemDeleteInput & { idempotencyKey?: string | undefined },
  rpc?: ProjectPunchItemsRpcClient,
): Promise<ProjectPunchItemDeleteResult> {
  return (await resolvePunchItemsRpc(rpc)).delete({
    ...input,
    idempotencyKey: input.idempotencyKey ?? crypto.randomUUID(),
  });
}

export async function deleteProjectPunchItemPhoto(
  input: ProjectPunchItemPhotoDeleteInput & { idempotencyKey?: string | undefined },
  rpc?: ProjectPunchItemsRpcClient,
): Promise<ProjectPunchItemPhotoDeleteResult> {
  return (await resolvePunchItemsRpc(rpc)).deletePhoto({
    ...input,
    idempotencyKey: input.idempotencyKey ?? crypto.randomUUID(),
  });
}

export async function listProjectHandovers(
  input: ProjectHandoverListInput,
  rpc?: ProjectHandoversRpcClient,
): Promise<ProjectHandoverListResult> {
  return (await resolveHandoversRpc(rpc)).list(input);
}

export async function getProjectHandover(
  input: ProjectHandoverGetInput,
  rpc?: ProjectHandoversRpcClient,
): Promise<ProjectHandoverDetail> {
  return (await resolveHandoversRpc(rpc)).get(input);
}

export async function createProjectHandover(
  input: ProjectHandoverCreateInput & { idempotencyKey?: string | undefined },
  rpc?: ProjectHandoversRpcClient,
): Promise<ProjectHandoverMutateResult> {
  return (await resolveHandoversRpc(rpc)).create({
    ...input,
    idempotencyKey: input.idempotencyKey ?? crypto.randomUUID(),
  });
}

export async function updateProjectHandover(
  input: ProjectHandoverUpdateInput & { idempotencyKey?: string | undefined },
  rpc?: ProjectHandoversRpcClient,
): Promise<ProjectHandoverMutateResult> {
  return (await resolveHandoversRpc(rpc)).update({
    ...input,
    idempotencyKey: input.idempotencyKey ?? crypto.randomUUID(),
  });
}

export async function markProjectHandoverReady(
  input: ProjectHandoverMarkReadyInput & { idempotencyKey?: string | undefined },
  rpc?: ProjectHandoversRpcClient,
): Promise<ProjectHandoverMutateResult> {
  return (await resolveHandoversRpc(rpc)).markReady({
    ...input,
    idempotencyKey: input.idempotencyKey ?? crypto.randomUUID(),
  });
}

export async function signProjectHandover(
  input: ProjectHandoverSignInput & { idempotencyKey?: string | undefined },
  rpc?: ProjectHandoversRpcClient,
): Promise<ProjectHandoverMutateResult> {
  return (await resolveHandoversRpc(rpc)).sign({
    ...input,
    idempotencyKey: input.idempotencyKey ?? crypto.randomUUID(),
  });
}

export async function voidProjectHandover(
  input: ProjectHandoverVoidInput & { idempotencyKey?: string | undefined },
  rpc?: ProjectHandoversRpcClient,
): Promise<ProjectHandoverMutateResult> {
  return (await resolveHandoversRpc(rpc)).void({
    ...input,
    idempotencyKey: input.idempotencyKey ?? crypto.randomUUID(),
  });
}

export async function deleteProjectHandover(
  input: ProjectHandoverDeleteInput & { idempotencyKey?: string | undefined },
  rpc?: ProjectHandoversRpcClient,
): Promise<ProjectHandoverDeleteResult> {
  return (await resolveHandoversRpc(rpc)).delete({
    ...input,
    idempotencyKey: input.idempotencyKey ?? crypto.randomUUID(),
  });
}
