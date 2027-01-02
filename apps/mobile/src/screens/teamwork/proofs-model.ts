// SPDX-License-Identifier: AGPL-3.0-only
// Pure domain model, exact 4-decimal percentage coordinate math (pure TS integer/BigInt),
// strict 4-MIME & <= 25 MiB revision file validation, Hermes-safe chunked RFC 4648 base64 encoder,
// authenticated multipart upload & header-only revision preview fetch (zero query tokens),
// single-flight action lock, scoped idempotency store, @Vy staleness fencing, and strongly-typed
// LudyClient RPC wrappers for Mobile Visual Deliverable Proofing (Wave 39A Slice 1, issue #12299).

import {
  isMfaRequired,
  isOrgAccessRevoked,
  isStepUpRequired,
  isUnauthenticated,
  requestHeaders,
  type LudyClient,
} from '@ludy/client';
import { normalizeServerUrl, resolveWebAppOrigin } from '../../config.ts';
import type { MessageKey } from '../../i18n.ts';
import {
  isSafeLocalReceiptUri,
  type CapturedReceiptAsset,
  type ReceiptBlobPort,
} from '../../platform/media.ts';
import {
  buildWebUrl,
  createIdempotencyKey,
  isSafeExternalWebUrl,
  isValidOrgSlug,
  type Locale,
  type RandomBytesPort,
} from '../approvals/format.ts';
import { isLikelyNetworkError, readErrorCodeAndStatus } from '../approvals/model.ts';
import {
  normalizeReceiptMimeType,
  sanitizeReceiptFilename,
  sniffReceiptBytes,
} from '../capture/validation.ts';
import { isValidUuid } from '../conversations/model.ts';
import type { TeamworkErrorKind } from './model.ts';
import type {
  CachedProjectProofsSnapshot,
  CachedProofAllowedMime,
  CachedProofDetailSnapshot,
  CachedProofItem,
  CachedProofKind,
  CachedProofPinItem,
  CachedProofRevisionItem,
  CachedProofStatus,
  TeamworkProofsCache,
} from './proofs-cache.ts';

export const PROOF_KINDS: readonly CachedProofKind[] = [
  'design',
  'document',
  'video_frame',
  'cad',
  'other',
];

export const PROOF_STATUS_FILTERS = [
  'all',
  'draft',
  'in_review',
  'changes_requested',
  'approved',
  'archived',
] as const;
export type ProofStatusFilter = (typeof PROOF_STATUS_FILTERS)[number];

export const PROOF_EDITABLE_STATUSES = ['draft', 'in_review'] as const;
export type ProofEditableStatus = (typeof PROOF_EDITABLE_STATUSES)[number];

export const PROOF_ALLOWED_MIMES: readonly CachedProofAllowedMime[] = [
  'image/png',
  'image/jpeg',
  'image/webp',
  'application/pdf',
];

export const MAX_PROOF_REVISION_BYTES = 25 * 1024 * 1024;
export const MAX_PROOF_TITLE_LEN = 200;
export const MAX_PROOF_DESC_LEN = 4000;
export const MAX_PROOF_REVISION_NOTES_LEN = 2000;
export const MAX_PROOF_PIN_BODY_LEN = 2000;
export const MAX_PROOF_DECISION_NOTE_LEN = 2000;
export const MAX_PROOF_RENDERED_PINS = 100;
export const PROOF_LIST_LIMIT = 200;

export const PROOF_PERCENT_COORD_RE = /^(?:100(?:\.0{1,4})?|(?:\d{1,2})(?:\.\d{1,4})?)$/;

export type ProofListApiResult = Awaited<ReturnType<LudyClient['projects']['proofs']['list']>>;
export type ProofDetailApiResult = Awaited<ReturnType<LudyClient['projects']['proofs']['get']>>;
export type ProofMutateApiResult = Awaited<ReturnType<LudyClient['projects']['proofs']['create']>>;
export type ProofPinMutateApiResult = Awaited<
  ReturnType<LudyClient['projects']['proofs']['pinCreate']>
>;
export type ProofPinLinkTaskApiResult = Awaited<
  ReturnType<LudyClient['projects']['proofs']['pinLinkTask']>
>;
export type ProofArchiveApiResult = Awaited<
  ReturnType<LudyClient['projects']['proofs']['archive']>
>;
export type ProofAdvisorApiResult = Awaited<
  ReturnType<LudyClient['projects']['proofs']['advise']>
>;
export type ProofAdvisorCluster = ProofAdvisorApiResult['clusters'][number];
export type ProofAdvisorTaskProposal = ProofAdvisorApiResult['taskProposals'][number];
export type ProofAdvisorFlagCode = ProofAdvisorApiResult['verifiedFlagCodes'][number];
export type ProofApplyProposalApiResult = Awaited<
  ReturnType<LudyClient['projects']['proofs']['applyProposal']>
>;

export interface ProofsClient {
  projects: {
    proofs: Pick<
      LudyClient['projects']['proofs'],
      | 'list'
      | 'get'
      | 'create'
      | 'update'
      | 'pinCreate'
      | 'pinResolve'
      | 'pinLinkTask'
      | 'decide'
      | 'archive'
      | 'advise'
      | 'applyProposal'
    >;
  };
}

export type ProofsErrorKind = TeamworkErrorKind | 'validation' | 'unknown';

export type ProofsActionOutcome<T> =
  | { ok: true; value: T }
  | {
      ok: false;
      kind: ProofsErrorKind;
      code: string | null;
      message: string | null;
      module?: string | null;
    };

export type ProofBadgeTone = 'info' | 'warn' | 'danger' | 'success';

// ============================================================================
// Pure 4-decimal percentage coordinate math (0.0000..100.0000, pure TS integer/BigInt)
// ============================================================================

const COORD_SCALE = 10_000;
const COORD_MAX_SCALED = 100 * COORD_SCALE;

function formatScaledCoord(scaled: number): string {
  const clamped = Math.max(0, Math.min(COORD_MAX_SCALED, Math.trunc(scaled)));
  const intPart = Math.floor(clamped / COORD_SCALE);
  const fracPart = clamped % COORD_SCALE;
  return `${intPart}.${fracPart.toString().padStart(4, '0')}`;
}

/**
 * Clamps a finite numeric percentage into [0, 100] and formats it as an exact 4-decimal string
 * ("0.0000".."100.0000") matching zProjectProofPercentCoord.
 */
export function clampPercentToDecimalString(raw: number): string | null {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return null;
  if (raw <= 0) return '0.0000';
  if (raw >= 100) return '100.0000';
  const scaled = Math.round(raw * COORD_SCALE);
  return formatScaledCoord(scaled);
}

/**
 * Converts a touch point (x, y) inside a laid-out canvas (width, height) into canonical 4-decimal
 * percentage coordinates ("0.0000".."100.0000"). Rejects non-positive dimensions and non-finite inputs.
 */
export function tapToProofPercentCoords(
  point: { x: number; y: number },
  layout: { width: number; height: number },
): { xPct: string; yPct: string } | null {
  if (
    !Number.isFinite(point.x) ||
    !Number.isFinite(point.y) ||
    !Number.isFinite(layout.width) ||
    !Number.isFinite(layout.height) ||
    layout.width <= 0 ||
    layout.height <= 0
  ) {
    return null;
  }
  const clampedX = Math.max(0, Math.min(layout.width, point.x));
  const clampedY = Math.max(0, Math.min(layout.height, point.y));
  const xPct = clampPercentToDecimalString((clampedX / layout.width) * 100);
  const yPct = clampPercentToDecimalString((clampedY / layout.height) * 100);
  if (xPct === null || yPct === null) return null;
  return { xPct, yPct };
}

/**
 * Parses a user-entered coordinate string (e.g. "50", "12.34", "12,3456") into a canonical
 * 4-decimal percentage string ("0.0000".."100.0000") using integer/BigInt digit parsing (zero float).
 */
export function normalizeManualPercentCoord(raw: string): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().replace(',', '.');
  if (!trimmed) return null;
  const match = /^(\d{1,3})(?:\.(\d+))?$/.exec(trimmed);
  if (!match) return null;
  const intVal = BigInt(match[1] ?? '0');
  const fracRaw = match[2] ?? '';
  let fracVal = 0n;
  if (fracRaw.length > 0) {
    if (fracRaw.length <= 4) {
      fracVal = BigInt(fracRaw.padEnd(4, '0'));
    } else {
      const head = fracRaw.slice(0, 4);
      const nextDigit = fracRaw.charCodeAt(4) - 48;
      fracVal = BigInt(head) + (nextDigit >= 5 ? 1n : 0n);
    }
  }
  const totalScaled = intVal * 10_000n + fracVal;
  if (totalScaled < 0n || totalScaled > 1_000_000n) return null;
  const intOut = totalScaled / 10_000n;
  const fracOut = totalScaled % 10_000n;
  return `${intOut.toString()}.${fracOut.toString().padStart(4, '0')}`;
}

/**
 * Safely parses a validated percentage coordinate string into a bounded [0, 100] number for layout positioning.
 */
export function percentStringToPositionRatio(pct: string): number {
  const normalized = normalizeManualPercentCoord(pct);
  if (!normalized) return 0;
  const [intPart = '0', fracPart = '0000'] = normalized.split('.');
  const scaled = Number.parseInt(intPart, 10) * COORD_SCALE + Number.parseInt(fracPart, 10);
  return Math.max(0, Math.min(100, scaled / COORD_SCALE));
}

export interface ContainedImageRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

/**
 * Computes the exact rendered rectangle of a `resizeMode="contain"` image inside a container box,
 * excluding any letterbox/pillarbox margins so mobile coordinates align 1:1 with web & portal shrink-wrapped images.
 */
export function computeContainedImageRect(
  container: { width: number; height: number },
  natural: { width: number; height: number } | null,
): ContainedImageRect | null {
  if (
    !Number.isFinite(container.width) ||
    !Number.isFinite(container.height) ||
    container.width <= 0 ||
    container.height <= 0
  ) {
    return null;
  }
  if (
    !natural ||
    !Number.isFinite(natural.width) ||
    !Number.isFinite(natural.height) ||
    natural.width <= 0 ||
    natural.height <= 0
  ) {
    return null;
  }
  const containerAspect = container.width / container.height;
  const imageAspect = natural.width / natural.height;
  if (imageAspect > containerAspect) {
    // Landscape relative to container: fits width, letterboxed top/bottom
    const width = container.width;
    const height = width / imageAspect;
    return {
      left: 0,
      top: (container.height - height) / 2,
      width,
      height,
    };
  }
  // Portrait relative to container: fits height, pillarboxed left/right
  const height = container.height;
  const width = height * imageAspect;
  return {
    left: (container.width - width) / 2,
    top: 0,
    width,
    height,
  };
}

/**
 * Converts a touch point in container coordinates to 4-decimal image percentage coordinates
 * inside the contained image rect, returning null if the tap landed on a letterbox bar.
 */
export function tapInContainedRectToPercentCoords(
  point: { x: number; y: number },
  rect: ContainedImageRect | null,
): { xPct: string; yPct: string } | null {
  if (!rect || rect.width <= 0 || rect.height <= 0) return null;
  const relX = point.x - rect.left;
  const relY = point.y - rect.top;
  if (relX < 0 || relX > rect.width || relY < 0 || relY > rect.height) {
    return null;
  }
  return tapToProofPercentCoords(
    { x: relX, y: relY },
    { width: rect.width, height: rect.height },
  );
}

/**
 * Builds a minimal update patch containing ONLY fields that actually changed, preventing
 * cached/truncated descriptions or stale concurrent edits from overwriting untouched fields.
 * Uses `baseline` (captured when Edit opened) to diff title/description/kind, and `live`
 * (the latest server proof) for `currentRevisionNo`, `status`, and `portalVisible` gating.
 */
export function buildProofUpdatePatch(
  baseline: Pick<
    CachedProofItem,
    'title' | 'description' | 'deliverableKind' | 'status' | 'portalVisible' | 'currentRevisionNo'
  >,
  draft: {
    title: string;
    description: string;
    deliverableKind: CachedProofKind;
    status: ProofEditableStatus;
    portalVisible: boolean;
    statusTouched?: boolean;
    portalVisibleTouched?: boolean;
  },
  live?: Pick<CachedProofItem, 'currentRevisionNo' | 'status' | 'portalVisible'>,
): {
  patch: {
    title?: string;
    description?: string | null;
    deliverableKind?: CachedProofKind;
    portalVisible?: boolean;
    status?: ProofEditableStatus;
  };
  hasChanges: boolean;
} {
  const effectiveLive = live ?? baseline;
  const hasRevision = effectiveLive.currentRevisionNo > 0;
  const canChangeStatus = effectiveLive.status === 'draft' || effectiveLive.status === 'in_review';
  const nextPortalVisible = hasRevision ? draft.portalVisible : false;
  const nextStatus: ProofEditableStatus | undefined = canChangeStatus
    ? nextPortalVisible
      ? 'in_review'
      : hasRevision
        ? draft.status
        : 'draft'
    : undefined;

  const normTitle = draft.title.trim();
  const normDesc = draft.description.trim() || null;
  const baselineDesc = baseline.description?.trim() || null;

  const patch: {
    title?: string;
    description?: string | null;
    deliverableKind?: CachedProofKind;
    portalVisible?: boolean;
    status?: ProofEditableStatus;
  } = {};

  if (normTitle !== baseline.title) patch.title = normTitle;
  if (normDesc !== baselineDesc) patch.description = normDesc;
  if (draft.deliverableKind !== baseline.deliverableKind) {
    patch.deliverableKind = draft.deliverableKind;
  }
  const allowPortalChange = draft.portalVisibleTouched !== false;
  const allowStatusChange = draft.statusTouched !== false || (allowPortalChange && nextPortalVisible);
  if (allowPortalChange && nextPortalVisible !== effectiveLive.portalVisible) {
    patch.portalVisible = nextPortalVisible;
  }
  if (allowStatusChange && nextStatus !== undefined && nextStatus !== effectiveLive.status) {
    patch.status = nextStatus;
  }

  return {
    patch,
    hasChanges: Object.keys(patch).length > 0,
  };
}

/**
 * Returns true when a 404 error code refers to a single proof, revision, or pin rather than the
 * entire project being missing or inaccessible.
 */
export function isEntityLevelProofNotFoundCode(code: string | null | undefined): boolean {
  return (
    code === 'PROJECT_PROOF_NOT_FOUND' ||
    code === 'PROJECT_PROOF_PIN_NOT_FOUND' ||
    code === 'PROJECT_PROOF_REVISION_NOT_FOUND'
  );
}

export type ProofFatalErrorSource = 'list' | 'detail' | 'preview' | 'mutation';

export type ProofFatalAction =
  | 'none'
  | 'preview-only'
  | 'refresh-permissions'
  | 'mfa'
  | 'drop-proof'
  | 'drop-detail'
  | 'clear-all';

/**
 * Determines how the mobile proofing UI and cache should react to a non-OK server outcome:
 * - Preview 404 (missing revision blob): keep detail & cache intact, show only preview error/retry.
 * - Mutation 403 (revoked manager role): keep read access & cache, surface error & reload permissions.
 * - Read/session auth, forbidden, module-disabled, or project 404: clear in-memory data & purge cache.
 * - Entity-level 404 (deleted proof/pin/revision): evict only that proof/detail, preserve sibling proofs.
 */
export function classifyProofFatalAction(
  outcome: { kind: ProofsErrorKind; code: string | null },
  source: ProofFatalErrorSource,
): ProofFatalAction {
  if (outcome.kind === 'mfa') return 'mfa';
  if (source === 'preview' && outcome.kind === 'not-found') return 'preview-only';
  if (source === 'mutation' && outcome.kind === 'forbidden') return 'refresh-permissions';
  if (
    outcome.kind === 'auth' ||
    outcome.kind === 'module-disabled' ||
    (source !== 'mutation' && outcome.kind === 'forbidden')
  ) {
    return 'clear-all';
  }
  if (outcome.kind === 'not-found') {
    if (source === 'list' || !isEntityLevelProofNotFoundCode(outcome.code)) {
      return 'clear-all';
    }
    if (outcome.code === 'PROJECT_PROOF_NOT_FOUND') return 'drop-proof';
    return 'drop-detail';
  }
  return 'none';
}

export function isTargetProofActive(
  activeProofId: string | null,
  targetProofId: string | null,
): boolean {
  return targetProofId !== null && activeProofId === targetProofId;
}

/**
 * Returns true when a failed mutation should auto-reload detail/list snapshots from the server
 * while keeping the mutation error banner visible (HTTP 409 conflicts, excluding local stale-advisor checks).
 */
export function shouldReloadProofAfterMutationOutcome(
  outcome: { kind: ProofsErrorKind; code: string | null },
  source: ProofFatalErrorSource,
): boolean {
  return (
    source === 'mutation' &&
    outcome.kind === 'conflict' &&
    outcome.code !== 'STALE_ADVISOR_SCOPE'
  );
}

/**
 * Builds a deterministic idempotency action key from normalized proposal content so re-running @Vy
 * with positional IDs ("proposal-1") never collides with an earlier applied or failed proposal.
 */
export function buildProposalIdempotencyActionKey(
  proofId: string,
  proposal: Pick<ProofAdvisorTaskProposal, 'title' | 'description' | 'priority'>,
  pinIds: readonly string[],
): string {
  const sortedPins = [...pinIds].sort().join(',');
  return `proposal:${proofId}:${proposal.priority}:${proposal.title.trim()}:${proposal.description.trim()}:${sortedPins}`;
}

/**
 * Filters a proposal's cited pin IDs to live open unlinked pins so applying after manual pin triage
 * avoids server 409 errors.
 */
export function resolveEligibleProposalPinIds(
  proposal: Pick<ProofAdvisorTaskProposal, 'pinIds'>,
  livePins: readonly CachedProofPinItem[],
): string[] {
  const eligible = new Set<string>();
  for (const pin of livePins) {
    if (pin.status === 'open' && !pin.linkedTaskId) {
      eligible.add(pin.id);
    }
  }
  return proposal.pinIds.filter((id) => eligible.has(id));
}

// ============================================================================
// Pure-TS Hermes-safe chunked RFC 4648 base64 encoder (no Buffer/btoa dependency)
// ============================================================================

const BASE64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

export function encodeBytesToBase64Chunked(bytes: Uint8Array): string {
  if (bytes.byteLength === 0) return '';
  const chunks: string[] = [];
  const step = 3 * 4096;
  for (let offset = 0; offset < bytes.byteLength; offset += step) {
    const end = Math.min(bytes.byteLength, offset + step);
    let out = '';
    for (let i = offset; i < end; i += 3) {
      const b0 = bytes[i] ?? 0;
      const has1 = i + 1 < end;
      const has2 = i + 2 < end;
      const b1 = has1 ? (bytes[i + 1] ?? 0) : 0;
      const b2 = has2 ? (bytes[i + 2] ?? 0) : 0;
      const triple = (b0 << 16) | (b1 << 8) | b2;
      out += BASE64_ALPHABET[(triple >> 18) & 0x3f];
      out += BASE64_ALPHABET[(triple >> 12) & 0x3f];
      out += has1 ? BASE64_ALPHABET[(triple >> 6) & 0x3f] : '=';
      out += has2 ? BASE64_ALPHABET[triple & 0x3f] : '=';
    }
    chunks.push(out);
  }
  return chunks.join('');
}

// ============================================================================
// Strict 4-MIME & <= 25 MiB revision file validation
// ============================================================================

export type ProofRevisionValidationReason =
  | 'empty'
  | 'too_large'
  | 'unsupported_type'
  | 'invalid_source';

export interface ValidatedProofRevisionAsset {
  uri: string | null;
  bytes: Uint8Array | null;
  filename: string;
  mimeType: CachedProofAllowedMime;
  sizeBytes: number;
}

export type ProofRevisionValidationResult =
  | { ok: true; value: ValidatedProofRevisionAsset }
  | { ok: false; reason: ProofRevisionValidationReason };

const ALLOWED_MIME_SET: ReadonlySet<string> = new Set(PROOF_ALLOWED_MIMES);

export function isAllowedProofMime(mime: string | null | undefined): mime is CachedProofAllowedMime {
  if (typeof mime !== 'string') return false;
  const base = (mime.split(';')[0] ?? '').trim().toLowerCase();
  return ALLOWED_MIME_SET.has(base);
}

/**
 * Validates a revision file before network upload:
 * - enforces strict 4-MIME allowlist (image/png, image/jpeg, image/webp, application/pdf);
 *   explicitly rejects SVG, HTML, XML, JavaScript, and unknown MIME types
 * - enforces 1 byte <= size <= 25 MiB
 * - verifies safe local device URI if uri is present
 * - sniffs magic bytes when bytes are present and rejects declared/actual mismatch
 * - sanitizes filename and aligns extension with the validated MIME
 */
export function validateProofRevisionAsset(asset: CapturedReceiptAsset): ProofRevisionValidationResult {
  const bytes = asset.bytes ?? null;
  const uri = asset.uri ? asset.uri.trim() : null;

  if (!bytes && !isSafeLocalReceiptUri(uri)) {
    return { ok: false, reason: 'invalid_source' };
  }
  if (uri !== null && !isSafeLocalReceiptUri(uri)) {
    return { ok: false, reason: 'invalid_source' };
  }

  const effectiveSize = bytes ? bytes.byteLength : asset.sizeBytes;
  if (!Number.isFinite(effectiveSize) || effectiveSize <= 0) {
    return { ok: false, reason: 'empty' };
  }
  if (effectiveSize > MAX_PROOF_REVISION_BYTES) {
    return { ok: false, reason: 'too_large' };
  }

  const declaredMime = normalizeReceiptMimeType(asset.mimeType);
  if (!declaredMime || !isAllowedProofMime(declaredMime)) {
    return { ok: false, reason: 'unsupported_type' };
  }

  let effectiveMime: CachedProofAllowedMime = declaredMime;
  if (bytes) {
    const sniffed = sniffReceiptBytes(bytes);
    if (!sniffed || !isAllowedProofMime(sniffed)) {
      return { ok: false, reason: 'unsupported_type' };
    }
    if (sniffed !== declaredMime) {
      return { ok: false, reason: 'unsupported_type' };
    }
    effectiveMime = sniffed;
  }

  const sanitizedName = sanitizeReceiptFilename(asset.filename, effectiveMime);
  return {
    ok: true,
    value: {
      uri,
      bytes,
      filename: sanitizedName,
      mimeType: effectiveMime,
      sizeBytes: effectiveSize,
    },
  };
}

// ============================================================================
// Safe text helpers & web fallback URL builder
// ============================================================================

function hasDisallowedControlChars(raw: string): boolean {
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code === 0x09 || code === 0x0a || code === 0x0d) continue;
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

export function validateProofText(
  raw: string,
  maxLen: number,
  required: boolean,
): { ok: true; value: string | null } | { ok: false; reason: 'empty' | 'too_long' | 'control_chars' } {
  if (hasDisallowedControlChars(raw)) return { ok: false, reason: 'control_chars' };
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return required ? { ok: false, reason: 'empty' } : { ok: true, value: null };
  }
  if (trimmed.length > maxLen) return { ok: false, reason: 'too_long' };
  return { ok: true, value: trimmed };
}

/**
 * Builds a validated browser URL for opening a project's proofing page on the web app (PDF fallback).
 * Never appends auth tokens or portal capability tokens in query strings.
 */
export function buildProjectProofWebUrl(
  serverUrl: string,
  orgSlug: string,
  projectId: string,
): { url: string; allowedOrigin: string } | null {
  const apiOrigin = normalizeServerUrl(serverUrl);
  if (!apiOrigin || !isValidOrgSlug(orgSlug) || !isValidUuid(projectId)) return null;
  const webOrigin = resolveWebAppOrigin(apiOrigin);
  if (!webOrigin) return null;
  const url = buildWebUrl(webOrigin, orgSlug, `/projects/${encodeURIComponent(projectId)}`);
  if (!url || !isSafeExternalWebUrl(url, webOrigin)) return null;
  return { url, allowedOrigin: webOrigin };
}

export function formatBytesShort(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1024) return `${Math.trunc(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

// ============================================================================
// Error classification, cache purge & action locks
// ============================================================================

function readModuleName(error: unknown): string | null {
  if (!error || typeof error !== 'object') return null;
  const data = (error as { data?: unknown }).data;
  if (!data || typeof data !== 'object') return null;
  const mod = (data as { module?: unknown }).module;
  return typeof mod === 'string' && mod.trim().length > 0 ? mod.trim() : null;
}

export function classifyProofsError(
  error: unknown,
  onKernelError?: (error: unknown) => void,
): Extract<ProofsActionOutcome<never>, { ok: false }> {
  onKernelError?.(error);
  const { code, status, message } = readErrorCodeAndStatus(error);
  const mod = readModuleName(error);

  if (isMfaRequired(error) || isStepUpRequired(error)) {
    return { ok: false, kind: 'mfa', code, message };
  }
  if (isUnauthenticated(error) || isOrgAccessRevoked(error) || status === 401) {
    return { ok: false, kind: 'auth', code, message };
  }
  if (code === 'MODULE_OFF' || code === 'MODULE_DISABLED') {
    return { ok: false, kind: 'module-disabled', code, message, module: mod };
  }
  if (status === 403 || code === 'FORBIDDEN') {
    return { ok: false, kind: 'forbidden', code, message };
  }
  if (status === 404 || code === 'NOT_FOUND') {
    return { ok: false, kind: 'not-found', code, message };
  }
  if (status === 415 || status === 422 || code === 'VALIDATION' || code === 'UNSUPPORTED_FILE_TYPE') {
    return { ok: false, kind: 'validation', code, message };
  }
  if (status === 409 || code?.startsWith('PROJECT_PROOF_')) {
    return { ok: false, kind: 'conflict', code, message };
  }
  if (isLikelyNetworkError(error)) {
    return { ok: false, kind: 'offline', code, message };
  }
  return { ok: false, kind: 'unknown', code, message };
}

export function shouldPurgeProofsCacheForError(kind: ProofsErrorKind): boolean {
  return kind === 'auth' || kind === 'mfa' || kind === 'module-disabled' || kind === 'forbidden';
}

export async function purgeProofsCacheOnError(
  cache: Pick<TeamworkProofsCache, 'clear' | 'clearScope' | 'removeProject'> &
    Partial<Pick<TeamworkProofsCache, 'removeProofDetail'>>,
  scope: { serverUrl: string; orgId: string | null; orgSlug: string; userId: string | null },
  projectId: string,
  kind: ProofsErrorKind,
  options?: { code?: string | null; proofId?: string | null },
): Promise<void> {
  if (kind === 'not-found' && scope.orgId && scope.userId) {
    const cacheScope = {
      serverUrl: scope.serverUrl,
      orgId: scope.orgId,
      orgSlug: scope.orgSlug,
      userId: scope.userId,
    };
    if (isEntityLevelProofNotFoundCode(options?.code)) {
      if (options?.proofId && cache.removeProofDetail) {
        await cache.removeProofDetail(cacheScope, projectId, options.proofId, {
          removeFromItems: options.code === 'PROJECT_PROOF_NOT_FOUND',
        });
      }
      return;
    }
    await cache.removeProject(cacheScope, projectId);
    return;
  }
  if (!shouldPurgeProofsCacheForError(kind)) return;
  if (scope.orgId && scope.userId) {
    await cache.clearScope({
      serverUrl: scope.serverUrl,
      orgId: scope.orgId,
      orgSlug: scope.orgSlug,
      userId: scope.userId,
    });
  } else {
    await cache.clear();
  }
}

export function shouldRetainProofIdempotencyKeyAfterError(kind: ProofsErrorKind): boolean {
  return kind === 'offline' || kind === 'unknown';
}

export interface ProofsActionLock {
  isBusy(): boolean;
  run<T>(fn: () => Promise<T>): Promise<T | null>;
}

export function createProofsActionLock(): ProofsActionLock {
  let busy = false;
  return {
    isBusy: () => busy,
    async run<T>(fn: () => Promise<T>): Promise<T | null> {
      if (busy) return null;
      busy = true;
      try {
        return await fn();
      } finally {
        busy = false;
      }
    },
  };
}

export interface ScopedProofsIdempotencyStore {
  getOrCreate(scopeKey: string, actionKey: string, crypto: RandomBytesPort): string;
  clearKey(scopeKey: string, actionKey: string): void;
  clearScope(scopeKey: string): void;
  clearAll(): void;
}

export function createScopedProofsIdempotencyStore(): ScopedProofsIdempotencyStore {
  const byScope = new Map<string, Map<string, string>>();
  return {
    getOrCreate(scopeKey, actionKey, crypto) {
      let inner = byScope.get(scopeKey);
      if (!inner) {
        inner = new Map<string, string>();
        byScope.set(scopeKey, inner);
      }
      const existing = inner.get(actionKey);
      if (existing) return existing;
      const fresh = createIdempotencyKey(crypto);
      inner.set(actionKey, fresh);
      return fresh;
    },
    clearKey(scopeKey, actionKey) {
      const inner = byScope.get(scopeKey);
      if (!inner) return;
      inner.delete(actionKey);
      if (inner.size === 0) byScope.delete(scopeKey);
    },
    clearScope(scopeKey) {
      byScope.delete(scopeKey);
    },
    clearAll() {
      byScope.clear();
    },
  };
}

export const sharedProofsIdempotencyStore: ScopedProofsIdempotencyStore =
  createScopedProofsIdempotencyStore();

export interface ProofAdvisorFenceScope {
  orgId: string;
  projectId: string;
  proofId: string;
}

export function buildProofAdvisorRunSig(
  scope: ProofAdvisorFenceScope,
  runSeq: number,
): string {
  return `${scope.orgId}|${scope.projectId}|${scope.proofId}|${runSeq}`;
}

export function isProofAdvisorRunSigCurrent(
  currentSig: string | null,
  expectedSig: string | null,
  expectedScope: ProofAdvisorFenceScope,
): boolean {
  if (!currentSig || !expectedSig || currentSig !== expectedSig) return false;
  return currentSig.startsWith(
    `${expectedScope.orgId}|${expectedScope.projectId}|${expectedScope.proofId}|`,
  );
}

export interface ProofAdvisorRequestFence {
  begin(scope: ProofAdvisorFenceScope): number;
  isCurrent(seq: number, scope: ProofAdvisorFenceScope): boolean;
  invalidate(): void;
}

export function createProofAdvisorRequestFence(): ProofAdvisorRequestFence {
  let activeSeq = 0;
  let activeKey: string | null = null;
  const encodeKey = (s: ProofAdvisorFenceScope) => `${s.orgId}|${s.projectId}|${s.proofId}`;
  return {
    begin(scope) {
      activeSeq += 1;
      activeKey = encodeKey(scope);
      return activeSeq;
    },
    isCurrent(seq, scope) {
      return seq === activeSeq && activeKey !== null && activeKey === encodeKey(scope);
    },
    invalidate() {
      activeSeq += 1;
      activeKey = null;
    },
  };
}

// ============================================================================
// Strongly-typed oRPC wrappers (11 endpoints)
// ============================================================================

export async function loadProjectProofsFromServer(
  client: ProofsClient,
  input: {
    projectId: string;
    projectName: string;
    includeArchived?: boolean;
    now?: () => number;
  },
  onKernelError?: (error: unknown) => void,
): Promise<ProofsActionOutcome<CachedProjectProofsSnapshot>> {
  if (!isValidUuid(input.projectId)) {
    return { ok: false, kind: 'validation', code: 'INVALID_PROJECT_ID', message: null };
  }
  try {
    const res: ProofListApiResult = await client.projects.proofs.list({
      projectId: input.projectId,
      includeArchived: input.includeArchived ?? false,
      limit: PROOF_LIST_LIMIT,
      offset: 0,
    });
    return {
      ok: true,
      value: {
        projectId: res.projectId,
        projectName: input.projectName,
        savedAt: (input.now ?? Date.now)(),
        canManage: res.canManage,
        total: res.total,
        summary: res.summary,
        items: res.items,
        truncated: res.total > res.items.length,
        details: [],
      },
    };
  } catch (error) {
    return classifyProofsError(error, onKernelError);
  }
}

export async function loadProjectProofDetailFromServer(
  client: ProofsClient,
  input: {
    projectId: string;
    proofId: string;
    now?: () => number;
  },
  onKernelError?: (error: unknown) => void,
): Promise<ProofsActionOutcome<CachedProofDetailSnapshot>> {
  if (!isValidUuid(input.projectId) || !isValidUuid(input.proofId)) {
    return { ok: false, kind: 'validation', code: 'INVALID_ID', message: null };
  }
  try {
    const res: ProofDetailApiResult = await client.projects.proofs.get({
      projectId: input.projectId,
      proofId: input.proofId,
    });
    return {
      ok: true,
      value: {
        proof: res.proof,
        revisions: res.revisions,
        pins: res.pins,
        canManage: res.canManage,
        savedAt: (input.now ?? Date.now)(),
      },
    };
  } catch (error) {
    return classifyProofsError(error, onKernelError);
  }
}

export async function createProjectProofOnServer(
  client: ProofsClient,
  input: {
    projectId: string;
    title: string;
    description?: string | null;
    deliverableKind: CachedProofKind;
    portalVisible: boolean;
    idempotencyKey: string;
  },
  onKernelError?: (error: unknown) => void,
): Promise<ProofsActionOutcome<ProofMutateApiResult>> {
  if (!isValidUuid(input.projectId) || !isValidUuid(input.idempotencyKey)) {
    return { ok: false, kind: 'validation', code: 'INVALID_ID', message: null };
  }
  const titleCheck = validateProofText(input.title, MAX_PROOF_TITLE_LEN, true);
  if (!titleCheck.ok || !titleCheck.value) {
    return { ok: false, kind: 'validation', code: 'INVALID_TITLE', message: null };
  }
  const descCheck = validateProofText(input.description ?? '', MAX_PROOF_DESC_LEN, false);
  if (!descCheck.ok) {
    return { ok: false, kind: 'validation', code: 'INVALID_DESCRIPTION', message: null };
  }
  try {
    const res = await client.projects.proofs.create({
      projectId: input.projectId,
      title: titleCheck.value,
      description: descCheck.value,
      deliverableKind: input.deliverableKind,
      portalVisible: input.portalVisible,
      idempotencyKey: input.idempotencyKey,
    });
    return { ok: true, value: res };
  } catch (error) {
    return classifyProofsError(error, onKernelError);
  }
}

export async function updateProjectProofOnServer(
  client: ProofsClient,
  input: {
    projectId: string;
    proofId: string;
    title?: string;
    description?: string | null;
    deliverableKind?: CachedProofKind;
    portalVisible?: boolean;
    status?: ProofEditableStatus;
    idempotencyKey: string;
  },
  onKernelError?: (error: unknown) => void,
): Promise<ProofsActionOutcome<ProofMutateApiResult>> {
  if (
    !isValidUuid(input.projectId) ||
    !isValidUuid(input.proofId) ||
    !isValidUuid(input.idempotencyKey)
  ) {
    return { ok: false, kind: 'validation', code: 'INVALID_ID', message: null };
  }
  let cleanTitle: string | undefined;
  if (input.title !== undefined) {
    const check = validateProofText(input.title, MAX_PROOF_TITLE_LEN, true);
    if (!check.ok || !check.value) {
      return { ok: false, kind: 'validation', code: 'INVALID_TITLE', message: null };
    }
    cleanTitle = check.value;
  }
  let cleanDesc: string | null | undefined;
  if (input.description !== undefined) {
    const check = validateProofText(input.description ?? '', MAX_PROOF_DESC_LEN, false);
    if (!check.ok) {
      return { ok: false, kind: 'validation', code: 'INVALID_DESCRIPTION', message: null };
    }
    cleanDesc = check.value;
  }
  try {
    const res = await client.projects.proofs.update({
      projectId: input.projectId,
      proofId: input.proofId,
      ...(cleanTitle !== undefined ? { title: cleanTitle } : {}),
      ...(cleanDesc !== undefined ? { description: cleanDesc } : {}),
      ...(input.deliverableKind !== undefined ? { deliverableKind: input.deliverableKind } : {}),
      ...(input.portalVisible !== undefined ? { portalVisible: input.portalVisible } : {}),
      ...(input.status !== undefined ? { status: input.status } : {}),
      idempotencyKey: input.idempotencyKey,
    });
    return { ok: true, value: res };
  } catch (error) {
    return classifyProofsError(error, onKernelError);
  }
}

export async function createProjectProofPinOnServer(
  client: ProofsClient,
  input: {
    projectId: string;
    proofId: string;
    revisionId: string;
    pageNo: number;
    xPct: string;
    yPct: string;
    body: string;
    idempotencyKey: string;
  },
  onKernelError?: (error: unknown) => void,
): Promise<ProofsActionOutcome<ProofPinMutateApiResult>> {
  if (
    !isValidUuid(input.projectId) ||
    !isValidUuid(input.proofId) ||
    !isValidUuid(input.revisionId) ||
    !isValidUuid(input.idempotencyKey)
  ) {
    return { ok: false, kind: 'validation', code: 'INVALID_ID', message: null };
  }
  const xNorm = normalizeManualPercentCoord(input.xPct);
  const yNorm = normalizeManualPercentCoord(input.yPct);
  if (!xNorm || !yNorm || !Number.isInteger(input.pageNo) || input.pageNo < 1) {
    return { ok: false, kind: 'validation', code: 'INVALID_COORDS', message: null };
  }
  const bodyCheck = validateProofText(input.body, MAX_PROOF_PIN_BODY_LEN, true);
  if (!bodyCheck.ok || !bodyCheck.value) {
    return { ok: false, kind: 'validation', code: 'INVALID_PIN_BODY', message: null };
  }
  try {
    const res = await client.projects.proofs.pinCreate({
      projectId: input.projectId,
      proofId: input.proofId,
      revisionId: input.revisionId,
      pageNo: input.pageNo,
      xPct: xNorm,
      yPct: yNorm,
      body: bodyCheck.value,
      idempotencyKey: input.idempotencyKey,
    });
    return { ok: true, value: res };
  } catch (error) {
    return classifyProofsError(error, onKernelError);
  }
}

export async function resolveProjectProofPinOnServer(
  client: ProofsClient,
  input: {
    projectId: string;
    proofId: string;
    pinId: string;
    status: 'open' | 'resolved';
    idempotencyKey: string;
  },
  onKernelError?: (error: unknown) => void,
): Promise<ProofsActionOutcome<ProofPinMutateApiResult>> {
  if (
    !isValidUuid(input.projectId) ||
    !isValidUuid(input.proofId) ||
    !isValidUuid(input.pinId) ||
    !isValidUuid(input.idempotencyKey)
  ) {
    return { ok: false, kind: 'validation', code: 'INVALID_ID', message: null };
  }
  try {
    const res = await client.projects.proofs.pinResolve({
      projectId: input.projectId,
      proofId: input.proofId,
      pinId: input.pinId,
      status: input.status,
      idempotencyKey: input.idempotencyKey,
    });
    return { ok: true, value: res };
  } catch (error) {
    return classifyProofsError(error, onKernelError);
  }
}

export async function linkProjectProofPinTaskOnServer(
  client: ProofsClient,
  input: {
    projectId: string;
    proofId: string;
    pinId: string;
    taskId?: string;
    idempotencyKey: string;
  },
  onKernelError?: (error: unknown) => void,
): Promise<ProofsActionOutcome<ProofPinLinkTaskApiResult>> {
  if (
    !isValidUuid(input.projectId) ||
    !isValidUuid(input.proofId) ||
    !isValidUuid(input.pinId) ||
    !isValidUuid(input.idempotencyKey) ||
    (input.taskId !== undefined && !isValidUuid(input.taskId))
  ) {
    return { ok: false, kind: 'validation', code: 'INVALID_ID', message: null };
  }
  try {
    const res = await client.projects.proofs.pinLinkTask({
      projectId: input.projectId,
      proofId: input.proofId,
      pinId: input.pinId,
      ...(input.taskId ? { taskId: input.taskId } : {}),
      idempotencyKey: input.idempotencyKey,
    });
    return { ok: true, value: res };
  } catch (error) {
    return classifyProofsError(error, onKernelError);
  }
}

export async function decideProjectProofOnServer(
  client: ProofsClient,
  input: {
    projectId: string;
    proofId: string;
    revisionId: string;
    decision: 'approved' | 'changes_requested';
    decisionNote?: string | null;
    idempotencyKey: string;
  },
  onKernelError?: (error: unknown) => void,
): Promise<ProofsActionOutcome<ProofMutateApiResult>> {
  if (
    !isValidUuid(input.projectId) ||
    !isValidUuid(input.proofId) ||
    !isValidUuid(input.revisionId) ||
    !isValidUuid(input.idempotencyKey)
  ) {
    return { ok: false, kind: 'validation', code: 'INVALID_ID', message: null };
  }
  const noteCheck = validateProofText(input.decisionNote ?? '', MAX_PROOF_DECISION_NOTE_LEN, false);
  if (!noteCheck.ok) {
    return { ok: false, kind: 'validation', code: 'INVALID_DECISION_NOTE', message: null };
  }
  try {
    const res = await client.projects.proofs.decide({
      projectId: input.projectId,
      proofId: input.proofId,
      revisionId: input.revisionId,
      decision: input.decision,
      decisionNote: noteCheck.value,
      idempotencyKey: input.idempotencyKey,
    });
    return { ok: true, value: res };
  } catch (error) {
    return classifyProofsError(error, onKernelError);
  }
}

export async function archiveProjectProofOnServer(
  client: ProofsClient,
  input: {
    projectId: string;
    proofId: string;
    idempotencyKey: string;
  },
  onKernelError?: (error: unknown) => void,
): Promise<ProofsActionOutcome<ProofArchiveApiResult>> {
  if (
    !isValidUuid(input.projectId) ||
    !isValidUuid(input.proofId) ||
    !isValidUuid(input.idempotencyKey)
  ) {
    return { ok: false, kind: 'validation', code: 'INVALID_ID', message: null };
  }
  try {
    const res = await client.projects.proofs.archive({
      projectId: input.projectId,
      proofId: input.proofId,
      idempotencyKey: input.idempotencyKey,
    });
    return { ok: true, value: res };
  } catch (error) {
    return classifyProofsError(error, onKernelError);
  }
}

/**
 * Click-only metered @Vy (gm) Proof Feedback Consolidation Advisor.
 * Never call automatically on sheet open, proof switch, or pin creation.
 */
export async function adviseProjectProofOnServer(
  client: ProofsClient,
  input: {
    projectId: string;
    proofId: string;
    revisionId?: string;
    locale: Locale;
  },
  onKernelError?: (error: unknown) => void,
): Promise<ProofsActionOutcome<ProofAdvisorApiResult>> {
  if (
    !isValidUuid(input.projectId) ||
    !isValidUuid(input.proofId) ||
    (input.revisionId !== undefined && !isValidUuid(input.revisionId))
  ) {
    return { ok: false, kind: 'validation', code: 'INVALID_ID', message: null };
  }
  try {
    const res = await client.projects.proofs.advise({
      projectId: input.projectId,
      proofId: input.proofId,
      ...(input.revisionId ? { revisionId: input.revisionId } : {}),
      locale: input.locale,
    });
    return { ok: true, value: res };
  } catch (error) {
    return classifyProofsError(error, onKernelError);
  }
}

/**
 * Applies a single @Vy follow-up task proposal only after explicit human confirmation (`confirmed === true`)
 * and scope staleness verification, passing a per-proposal idempotency key.
 */
export async function applyProjectProofProposalOnServer(
  client: ProofsClient,
  input: {
    projectId: string;
    proofId: string;
    proposal: ProofAdvisorTaskProposal;
    pinIds?: readonly string[];
    confirmed: boolean;
    idempotencyKey: string;
    isScopeCurrent?: () => boolean;
  },
  onKernelError?: (error: unknown) => void,
): Promise<ProofsActionOutcome<ProofApplyProposalApiResult>> {
  if (!input.confirmed) {
    return {
      ok: false,
      kind: 'validation',
      code: 'HUMAN_CONFIRMATION_REQUIRED',
      message: null,
    };
  }
  if (input.isScopeCurrent && !input.isScopeCurrent()) {
    return {
      ok: false,
      kind: 'conflict',
      code: 'STALE_ADVISOR_SCOPE',
      message: null,
    };
  }
  const effectivePinIds = input.pinIds ? [...input.pinIds] : input.proposal.pinIds;
  if (
    !isValidUuid(input.projectId) ||
    !isValidUuid(input.proofId) ||
    !isValidUuid(input.idempotencyKey) ||
    effectivePinIds.length === 0 ||
    !effectivePinIds.every(isValidUuid)
  ) {
    return { ok: false, kind: 'validation', code: 'INVALID_PROPOSAL', message: null };
  }
  try {
    const res = await client.projects.proofs.applyProposal({
      projectId: input.projectId,
      proofId: input.proofId,
      title: input.proposal.title,
      description: input.proposal.description,
      priority: input.proposal.priority,
      pinIds: effectivePinIds,
      idempotencyKey: input.idempotencyKey,
    });
    return { ok: true, value: res };
  } catch (error) {
    return classifyProofsError(error, onKernelError);
  }
}

// ============================================================================
// Authenticated Multipart Revision Upload & Header-Only Preview Fetch
// ============================================================================

export interface ProofRevisionUploadResult {
  revision: CachedProofRevisionItem;
  proof: CachedProofItem;
}

export interface ProofRevisionHttpDeps {
  fetchFn?: typeof fetch;
  getAccessToken: () => Promise<string | null>;
  blobPort?: ReceiptBlobPort;
  onKernelError?: (error: unknown) => void;
}

async function parseHttpProblem(response: Response): Promise<{ code: string | null; message: string | null }> {
  try {
    const raw: unknown = await response.json();
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { code: null, message: null };
    const o = raw as Record<string, unknown>;
    const code = typeof o['code'] === 'string' && o['code'].trim() ? o['code'].trim() : null;
    const message =
      typeof o['detail'] === 'string' && o['detail'].trim()
        ? o['detail'].trim()
        : typeof o['message'] === 'string' && o['message'].trim()
          ? o['message'].trim()
          : typeof o['title'] === 'string' && o['title'].trim()
            ? o['title'].trim()
            : null;
    return { code, message };
  } catch {
    return { code: null, message: null };
  }
}

function classifyHttpStatus(
  status: number,
  problem: { code: string | null; message: string | null },
  onKernelError?: (error: unknown) => void,
): Extract<ProofsActionOutcome<never>, { ok: false }> {
  const synthetic = { status, code: problem.code, message: problem.message };
  if (status === 401 || status === 403 || problem.code === 'MFA_REQUIRED') {
    onKernelError?.(synthetic);
  }
  if (problem.code === 'MFA_REQUIRED' || problem.code === 'STEP_UP_REQUIRED') {
    return { ok: false, kind: 'mfa', code: problem.code, message: problem.message };
  }
  if (status === 401) {
    return { ok: false, kind: 'auth', code: problem.code, message: problem.message };
  }
  if (problem.code === 'MODULE_OFF' || problem.code === 'MODULE_DISABLED') {
    return { ok: false, kind: 'module-disabled', code: problem.code, message: problem.message };
  }
  if (status === 403) {
    return { ok: false, kind: 'forbidden', code: problem.code, message: problem.message };
  }
  if (status === 404) {
    return { ok: false, kind: 'not-found', code: problem.code, message: problem.message };
  }
  if (status === 409) {
    return { ok: false, kind: 'conflict', code: problem.code, message: problem.message };
  }
  if (status === 413 || status === 415 || status === 422) {
    return { ok: false, kind: 'validation', code: problem.code, message: problem.message };
  }
  return { ok: false, kind: 'unknown', code: problem.code, message: problem.message };
}

/**
 * Uploads a new deliverable revision via multipart FormData to
 * POST /api/projects/:projectId/proofs/:proofId/revisions.
 * Enforces strict 4-MIME allowlist & <= 25 MiB before network send and passes auth strictly in headers.
 */
export async function uploadProjectProofRevisionOnServer(
  input: {
    serverUrl: string;
    orgSlug: string;
    projectId: string;
    proofId: string;
    asset: CapturedReceiptAsset;
    notes?: string | null;
  },
  deps: ProofRevisionHttpDeps,
): Promise<ProofsActionOutcome<ProofRevisionUploadResult>> {
  const origin = normalizeServerUrl(input.serverUrl);
  if (!origin || !isValidOrgSlug(input.orgSlug) || !isValidUuid(input.projectId) || !isValidUuid(input.proofId)) {
    return { ok: false, kind: 'validation', code: 'INVALID_TARGET', message: null };
  }

  const precheck = validateProofRevisionAsset(input.asset);
  if (!precheck.ok) {
    return {
      ok: false,
      kind: 'validation',
      code: `REVISION_${precheck.reason.toUpperCase()}`,
      message: null,
    };
  }

  const notesCheck = validateProofText(input.notes ?? '', MAX_PROOF_REVISION_NOTES_LEN, false);
  if (!notesCheck.ok) {
    return { ok: false, kind: 'validation', code: 'INVALID_REVISION_NOTES', message: null };
  }

  let effectiveBytes = precheck.value.bytes;
  if (!effectiveBytes && precheck.value.uri && deps.blobPort) {
    try {
      const read = await deps.blobPort.readBytes(precheck.value.uri);
      const recheck = validateProofRevisionAsset({
        ...input.asset,
        bytes: read,
        sizeBytes: read.byteLength,
      });
      if (!recheck.ok) {
        return {
          ok: false,
          kind: 'validation',
          code: `REVISION_${recheck.reason.toUpperCase()}`,
          message: null,
        };
      }
      effectiveBytes = read;
    } catch {
      return { ok: false, kind: 'validation', code: 'REVISION_INVALID_SOURCE', message: null };
    }
  }

  const accessToken = await deps.getAccessToken();
  if (!accessToken) {
    return { ok: false, kind: 'offline', code: 'NO_TOKEN', message: null };
  }

  const url = `${origin}/api/projects/${encodeURIComponent(input.projectId)}/proofs/${encodeURIComponent(input.proofId)}/revisions`;
  const headers = requestHeaders(accessToken, input.orgSlug);
  const fetchFn = deps.fetchFn ?? fetch;

  try {
    const form = new FormData();
    if (precheck.value.uri) {
      // On React Native, prefer the native `{ uri, name, type }` file descriptor after byte validation
      // because RN's BlobManager throws on `new Blob([Uint8Array])`.
      form.append(
        'file',
        {
          uri: precheck.value.uri,
          name: precheck.value.filename,
          type: precheck.value.mimeType,
        } as unknown as Blob,
      );
    } else if (effectiveBytes) {
      const copy = new Uint8Array(effectiveBytes.byteLength);
      copy.set(effectiveBytes);
      const blob = new Blob([copy], { type: precheck.value.mimeType });
      form.append('file', blob, precheck.value.filename);
    } else {
      return { ok: false, kind: 'validation', code: 'REVISION_INVALID_SOURCE', message: null };
    }
    if (notesCheck.value) {
      form.append('notes', notesCheck.value);
    }

    const response = await fetchFn(url, {
      method: 'POST',
      headers,
      body: form,
      credentials: 'omit',
      cache: 'no-store',
      redirect: 'error',
    });
    if (!response.ok) {
      const problem = await parseHttpProblem(response);
      return classifyHttpStatus(response.status, problem, deps.onKernelError);
    }
    const raw: unknown = await response.json();
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { ok: false, kind: 'unknown', code: 'INVALID_RESPONSE', message: null };
    }
    const o = raw as Record<string, unknown>;
    const revision = o['revision'] as CachedProofRevisionItem | undefined;
    const proof = o['proof'] as CachedProofItem | undefined;
    if (!revision || !proof || typeof revision.id !== 'string' || typeof proof.id !== 'string') {
      return { ok: false, kind: 'unknown', code: 'INVALID_RESPONSE', message: null };
    }
    return { ok: true, value: { revision, proof } };
  } catch (error) {
    return classifyProofsError(error, deps.onKernelError);
  }
}

export type ProofRevisionPreviewData =
  | {
      kind: 'image';
      mimeType: 'image/png' | 'image/jpeg' | 'image/webp';
      dataUri: string;
      sizeBytes: number;
    }
  | {
      kind: 'pdf';
      mimeType: 'application/pdf';
      sizeBytes: number;
    };

/**
 * Fetches a revision file strictly with Bearer + org headers (ZERO query-string tokens) from
 * GET /api/projects/proofs/revisions/:id, verifies the response MIME & magic bytes against
 * the 4-MIME allowlist, and converts images to an in-memory data URI for safe rendering.
 */
export async function fetchProjectProofRevisionPreviewOnServer(
  input: {
    serverUrl: string;
    orgSlug: string;
    revisionId: string;
    signal?: AbortSignal;
  },
  deps: Pick<ProofRevisionHttpDeps, 'fetchFn' | 'getAccessToken' | 'onKernelError'>,
): Promise<ProofsActionOutcome<ProofRevisionPreviewData>> {
  const origin = normalizeServerUrl(input.serverUrl);
  if (!origin || !isValidOrgSlug(input.orgSlug) || !isValidUuid(input.revisionId)) {
    return { ok: false, kind: 'validation', code: 'INVALID_TARGET', message: null };
  }

  const accessToken = await deps.getAccessToken();
  if (!accessToken) {
    return { ok: false, kind: 'offline', code: 'NO_TOKEN', message: null };
  }

  const url = `${origin}/api/projects/proofs/revisions/${encodeURIComponent(input.revisionId)}`;
  const headers = requestHeaders(accessToken, input.orgSlug);
  const fetchFn = deps.fetchFn ?? fetch;

  try {
    const response = await fetchFn(url, {
      method: 'GET',
      headers,
      credentials: 'omit',
      cache: 'no-store',
      redirect: 'error',
      ...(input.signal ? { signal: input.signal } : {}),
    });
    if (!response.ok) {
      const problem = await parseHttpProblem(response);
      return classifyHttpStatus(response.status, problem, deps.onKernelError);
    }

    const declaredMime = normalizeReceiptMimeType(response.headers.get('content-type'));
    if (!declaredMime || !isAllowedProofMime(declaredMime)) {
      return { ok: false, kind: 'validation', code: 'UNSUPPORTED_FILE_TYPE', message: null };
    }

    const rawLength = response.headers.get('content-length');
    if (rawLength) {
      const parsedLen = Number(rawLength.trim());
      if (Number.isFinite(parsedLen) && parsedLen > MAX_PROOF_REVISION_BYTES) {
        return { ok: false, kind: 'validation', code: 'INVALID_PREVIEW_SIZE', message: null };
      }
    }

    const buffer = await response.arrayBuffer();
    const bytes = new Uint8Array(buffer);
    if (bytes.byteLength === 0 || bytes.byteLength > MAX_PROOF_REVISION_BYTES) {
      return { ok: false, kind: 'validation', code: 'INVALID_PREVIEW_SIZE', message: null };
    }

    const sniffed = sniffReceiptBytes(bytes);
    if (!sniffed || sniffed !== declaredMime) {
      return { ok: false, kind: 'validation', code: 'UNSUPPORTED_FILE_TYPE', message: null };
    }

    if (sniffed === 'application/pdf') {
      return {
        ok: true,
        value: {
          kind: 'pdf',
          mimeType: 'application/pdf',
          sizeBytes: bytes.byteLength,
        },
      };
    }

    const base64 = encodeBytesToBase64Chunked(bytes);
    return {
      ok: true,
      value: {
        kind: 'image',
        mimeType: sniffed,
        dataUri: `data:${sniffed};base64,${base64}`,
        sizeBytes: bytes.byteLength,
      },
    };
  } catch (error) {
    return classifyProofsError(error, deps.onKernelError);
  }
}

// ============================================================================
// Pure UI filters & label/tone helpers
// ============================================================================

export function filterProjectProofs(
  items: readonly CachedProofItem[],
  statusFilter: ProofStatusFilter,
  kindFilter: CachedProofKind | 'all',
): CachedProofItem[] {
  return items.filter((item) => {
    if (statusFilter !== 'all' && item.status !== statusFilter) return false;
    if (kindFilter !== 'all' && item.deliverableKind !== kindFilter) return false;
    return true;
  });
}

export function proofStatusLabelKey(status: CachedProofStatus): MessageKey {
  switch (status) {
    case 'draft':
      return 'teamwork.proofs.status.draft';
    case 'in_review':
      return 'teamwork.proofs.status.in_review';
    case 'changes_requested':
      return 'teamwork.proofs.status.changes_requested';
    case 'approved':
      return 'teamwork.proofs.status.approved';
    case 'archived':
      return 'teamwork.proofs.status.archived';
  }
}

export function proofStatusTone(status: CachedProofStatus): ProofBadgeTone {
  switch (status) {
    case 'approved':
      return 'success';
    case 'changes_requested':
      return 'danger';
    case 'in_review':
      return 'warn';
    case 'draft':
    case 'archived':
      return 'info';
  }
}

export function proofKindLabelKey(kind: CachedProofKind): MessageKey {
  switch (kind) {
    case 'design':
      return 'teamwork.proofs.kind.design';
    case 'document':
      return 'teamwork.proofs.kind.document';
    case 'video_frame':
      return 'teamwork.proofs.kind.video_frame';
    case 'cad':
      return 'teamwork.proofs.kind.cad';
    case 'other':
      return 'teamwork.proofs.kind.other';
  }
}

export function proofAdvisorChangeKindLabelKey(
  kind: ProofAdvisorCluster['changeKind'],
): MessageKey {
  switch (kind) {
    case 'minor_fix':
      return 'teamwork.proofs.advisor.changeKind.minor_fix';
    case 'revision_request':
      return 'teamwork.proofs.advisor.changeKind.revision_request';
    case 'scope_change':
      return 'teamwork.proofs.advisor.changeKind.scope_change';
    case 'clarification':
      return 'teamwork.proofs.advisor.changeKind.clarification';
  }
}

export function proofAdvisorPriorityLabelKey(
  priority: ProofAdvisorCluster['priority'],
): MessageKey {
  switch (priority) {
    case 'high':
      return 'teamwork.proofs.advisor.priority.high';
    case 'medium':
      return 'teamwork.proofs.advisor.priority.medium';
    case 'low':
      return 'teamwork.proofs.advisor.priority.low';
  }
}

export function proofAdvisorPriorityTone(
  priority: ProofAdvisorCluster['priority'],
): ProofBadgeTone {
  switch (priority) {
    case 'high':
      return 'danger';
    case 'medium':
      return 'warn';
    case 'low':
      return 'info';
  }
}

export function proofAdvisorFlagLabelKey(code: ProofAdvisorFlagCode): MessageKey {
  switch (code) {
    case 'OPEN_PINS_PENDING':
      return 'teamwork.proofs.advisor.flag.OPEN_PINS_PENDING';
    case 'NO_OPEN_PINS':
      return 'teamwork.proofs.advisor.flag.NO_OPEN_PINS';
    case 'CLIENT_TAINTED_FEEDBACK':
      return 'teamwork.proofs.advisor.flag.CLIENT_TAINTED_FEEDBACK';
    case 'CHANGES_REQUESTED':
      return 'teamwork.proofs.advisor.flag.CHANGES_REQUESTED';
    case 'UNLINKED_OPEN_PINS':
      return 'teamwork.proofs.advisor.flag.UNLINKED_OPEN_PINS';
    case 'MULTI_REVISION_FEEDBACK':
      return 'teamwork.proofs.advisor.flag.MULTI_REVISION_FEEDBACK';
    case 'SCOPE_CHANGE_SIGNAL':
      return 'teamwork.proofs.advisor.flag.SCOPE_CHANGE_SIGNAL';
  }
}

export function canUploadProofRevision(proof: CachedProofItem, canManage: boolean): boolean {
  return canManage && proof.status !== 'approved' && proof.status !== 'archived';
}

export function canCreateProofPin(proof: CachedProofItem, canWrite: boolean): boolean {
  return canWrite && proof.status !== 'approved' && proof.status !== 'archived';
}

export function canDecideProof(
  proof: CachedProofItem,
  activeRevision: Pick<CachedProofRevisionItem, 'revisionNo'> | null,
  canManage: boolean,
): boolean {
  return (
    canManage &&
    proof.status !== 'approved' &&
    proof.status !== 'archived' &&
    activeRevision !== null &&
    activeRevision.revisionNo === proof.currentRevisionNo
  );
}

export function sortProofRevisionsNewestFirst(
  revisions: readonly CachedProofRevisionItem[],
): CachedProofRevisionItem[] {
  return [...revisions].sort((a, b) => b.revisionNo - a.revisionNo);
}

export function selectPinsForRevision(
  pins: readonly CachedProofPinItem[],
  revisionId: string | null,
  pageNo?: number,
): CachedProofPinItem[] {
  if (!revisionId) return [];
  const matched = pins.filter(
    (p) => p.revisionId === revisionId && (pageNo === undefined || p.pageNo === pageNo),
  );
  return matched
    .sort((a, b) => a.pinNo - b.pinNo)
    .slice(0, MAX_PROOF_RENDERED_PINS);
}
