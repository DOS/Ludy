// SPDX-License-Identifier: AGPL-3.0-only
// Scoped external REST API edge helpers for /api/v1/social/* (#13453).
// Mirrors apps/kernel/src/sign-api-v1.ts (#4441): verifies Bearer ludy_sk_... keys via SHA-256 against
// ludy_social.api_key_* SECURITY DEFINER functions, enforces org_app_on('social') + billing entitlements
// (opaque 404), scope separation (social:read, social:media, social:draft, social:publish), optional
// allowed_channel_set_ids restrictions, strict approval-policy enforcement (403 on fourEyes/clientApproval/
// multi-approver channels for direct schedule/immediate), per-IP + per-key rate limits, Cache-Control: no-store,
// idempotent post creation, and streaming video uploads respecting SOCIAL_VIDEO_MAX_BYTES.
import { sql } from 'kysely';
import {
  resolveSoftHardQuota,
  type ResourceQuotaSnapshotReader,
  type ResourceQuotasSnapshot,
} from '@ludy/kernel';
import {
  MAX_SOCIAL_VIDEO_MS,
  MAX_UPLOAD_BYTES,
  zSocialApiKeyScope,
  zSocialApiV1PostCreateInput,
  type SocialApiKeyScope,
  type SocialApiV1PostCreateInput,
} from '@ludy/kernel-contract';
import {
  BlobTooLargeError,
  DomainError,
  entitledTo,
  fileKey,
  putFile,
  sha256Hex,
  stagedWriteFor,
  type BlobStore,
  type ErrorStatus,
  type Runtime,
} from '@ludy/kernel-runtime';
import {
  BannedWordsTooComplex,
  CAPABILITIES,
  COVER_IMAGE_MAX_BYTES,
  COVER_IMAGE_TYPES,
  COVER_RULES,
  REEL_COVER_REFUSED,
  REMOVE_AT_MIN_GAP_MS,
  bannedBudget,
  contentHash,
  coverOf,
  effectiveContent,
  findBannedInTexts,
  isDiscordForum,
  isProvider,
  isValidTimeZone,
  linkCardThumbOf,
  mediaKindOf,
  postTypeOf,
  removeAtFit,
  validateVariant,
  variantTexts,
  videoTitleRule,
  withChannelSignature,
  wordsForChannel,
  type BannedWord,
  type Provider,
} from '@ludy/mod-social';
import {
  createVideoStreamProbe,
  hasVideoTrack,
  imageSize,
  sniffVideo,
  videoDurationMs,
  type ImageSize,
} from './media-probe.ts';
import { sizeText } from './media-seal.ts';
import { safeFilename, sniffType } from './sniff.ts';
import type { SignBilling, SignTokenLimiterFn } from './sign-link.ts';

export const SOCIAL_API_V1_IP_PER_MINUTE = 120;
export const SOCIAL_API_V1_KEY_READ_PER_MINUTE = 60;
export const SOCIAL_API_V1_KEY_MEDIA_PER_MINUTE = 30;
export const SOCIAL_API_V1_KEY_WRITE_PER_MINUTE = 30;

const API_KEY_BEARER_RE = /^Bearer\s+(ludy_sk_[A-Za-z0-9_-]{32,64})$/i;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ALLOWED_API_IMAGE_TYPES: readonly string[] = ['image/jpeg', 'image/png'];

const DRAFT_REFUSED_ISSUES = new Set<string>([
  'CONTENT_REQUIRED',
  'COVER_INVALID',
  'COVER_NEEDS_VIDEO',
  'COVER_NOT_SUPPORTED',
  'COVER_OUT_OF_RANGE',
  'LINK_CARD_INVALID',
  'REEL_COVER_NOT_SUPPORTED',
  'REMOVE_AT_INVALID',
  'REMOVE_AT_NOT_SUPPORTED',
  'SIGNATURE_INVALID',
  'POST_TYPE_NOT_SUPPORTED',
]);

interface RawAuthResult {
  status: 'unauthorized' | 'not_found' | 'ok';
  orgId?: string;
  orgSlug?: string;
  keyId?: string;
  keyPrefix?: string;
  scopes?: string[];
  allowedChannelSetIds?: string[];
  createdBy?: string | null;
}

interface RawSqlActionResult {
  status: 'unauthorized' | 'not_found' | 'forbidden' | 'post_not_found' | 'idempotency_conflict' | 'replayed' | 'error' | 'ok';
  code?: string;
  httpStatus?: number;
  message?: string;
  details?: Record<string, unknown>;
  requiredScope?: string;
  retryAfterSeconds?: number;
  items?: unknown[];
  counted?: boolean;
  fileId?: string;
  duplicate?: boolean;
  mime?: string;
  sizeBytes?: number;
  width?: number | null;
  height?: number | null;
  durationMs?: number | null;
  channels?: PreflightChannel[];
  media?: PreflightMedia[];
  cover?: PreflightCover | null;
  bannedWords?: BannedWord[];
  replayed?: boolean;
  response?: SocialApiV1PostCreateResult;
  post?: Record<string, unknown>;
}

interface PreflightChannel {
  id: string;
  provider: string;
  status: string;
  fourEyes: boolean;
  clientApproval: boolean;
  approvalsRequired: number;
  signature: string | null;
}

interface PreflightMedia {
  fileId: string;
  generation: string | null;
  mime: string;
  sizeBytes: number;
  durationMs: number | null;
  width: number | null;
  height: number | null;
}

interface PreflightCover {
  fileId: string;
  mime: string;
  sizeBytes: number;
}

export interface SocialApiV1MediaResult {
  fileId: string;
  mime: string;
  sizeBytes: number;
  width: number | null;
  height: number | null;
  durationMs: number | null;
  duplicate: boolean;
}

export interface SocialApiV1PostCreateVariant {
  variantId: string;
  connectionId: string;
  provider: string;
  status: string;
}

export interface SocialApiV1PostCreateResult {
  postId: string;
  status: string;
  variants: SocialApiV1PostCreateVariant[];
}

export interface SocialApiV1AuthContext {
  keySha256: string;
  orgId: string;
  orgSlug: string;
  keyId: string;
}

export type SocialApiV1BillingSnapshotPort = (
  orgId: string,
) => Promise<
  | { readonly kind: 'self_host' }
  | { readonly kind: 'unavailable'; readonly reason?: string | undefined }
  | { readonly kind: 'fresh'; readonly snapshot: { readonly quotas?: ResourceQuotasSnapshot['quotas'] | undefined } }
  | { readonly kind: 'stale'; readonly snapshot: { readonly quotas?: ResourceQuotasSnapshot['quotas'] | undefined } }
>;

export type SocialApiV1Outcome<T> =
  | { status: 'unauthorized' }
  | { status: 'not_found' }
  | { status: 'forbidden'; requiredScope?: SocialApiKeyScope | undefined; code?: string | undefined; message?: string | undefined }
  | { status: 'rate_limited'; retryAfterSeconds: number }
  | { status: 'ok'; data: T; replayed?: boolean | undefined };

function toQuotaReader(port: SocialApiV1BillingSnapshotPort | undefined): ResourceQuotaSnapshotReader | undefined {
  if (!port) return undefined;
  return async (orgId) => {
    const res = await port(orgId);
    if (res.kind === 'self_host') return { kind: 'self_host' };
    if (res.kind === 'unavailable') return res.reason !== undefined ? { kind: 'unavailable', reason: res.reason } : { kind: 'unavailable' };
    if (!res.snapshot.quotas) return { kind: 'self_host' };
    return res.kind === 'fresh'
      ? { kind: 'fresh', snapshot: { quotas: res.snapshot.quotas } }
      : { kind: 'stale', snapshot: { quotas: res.snapshot.quotas } };
  };
}

function toErrorStatus(status: number | undefined): ErrorStatus {
  if (
    status === 400 ||
    status === 401 ||
    status === 403 ||
    status === 404 ||
    status === 409 ||
    status === 413 ||
    status === 415 ||
    status === 422 ||
    status === 429 ||
    status === 500 ||
    status === 503
  ) {
    return status;
  }
  return 422;
}

function throwActionError(row: RawSqlActionResult): never {
  const status = toErrorStatus(row.httpStatus);
  const message = row.message ?? 'Request rejected';
  const details =
    row.details && isPlainObject(row.details)
      ? row.details
      : typeof row.retryAfterSeconds === 'number' && Number.isFinite(row.retryAfterSeconds)
        ? { retryAfterSeconds: row.retryAfterSeconds }
        : undefined;
  switch (row.code) {
    case 'IDEMPOTENCY_KEY_REQUIRED':
    case 'CHANNEL_SET_NOT_FOUND':
    case 'CHANNEL_NOT_FOUND':
    case 'MEDIA_NOT_FOUND':
    case 'MEDIA_ARCHIVED':
    case 'FILE_IS_DOCUMENT':
    case 'QUOTA_EXCEEDED':
    case 'UPLOAD_LIMIT_REACHED':
    case 'INVALID_STORAGE_KEY':
    case 'UNSUPPORTED_TYPE':
    case 'NO_FILE':
    case 'SCHEDULE_IN_PAST':
    case 'INTERNAL':
      throw new DomainError(row.code, status, message, details);
    default:
      throw new DomainError('VALIDATION', status, message, details);
  }
}

function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) =>
    v !== null && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(
          Object.entries(v as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
        )
      : v,
  );
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export function parseSocialApiKeyBearer(authHeader: string | undefined): string | null {
  if (!authHeader) return null;
  const trimmed = authHeader.trim();
  const match = API_KEY_BEARER_RE.exec(trimmed);
  if (!match) return null;
  const raw = match[1] as string;
  if (!raw.startsWith('ludy_sk_')) return null;
  return sha256Hex(raw);
}

async function authenticateApiKey(
  runtime: Runtime,
  billing: SignBilling,
  authHeader: string | undefined,
  requiredScope: SocialApiKeyScope | readonly SocialApiKeyScope[],
  limitKey?: SignTokenLimiterFn,
  peekLimitKey?: SignTokenLimiterFn,
): Promise<
  | { status: 'unauthorized' }
  | { status: 'not_found' }
  | { status: 'forbidden'; requiredScope: SocialApiKeyScope }
  | { status: 'rate_limited'; retryAfterSeconds: number }
  | { status: 'ok'; keySha256: string; orgId: string; orgSlug: string; keyId: string }
> {
  const keySha256 = parseSocialApiKeyBearer(authHeader);
  if (!keySha256) return { status: 'unauthorized' };

  const preDecision = peekLimitKey?.(keySha256);
  if (preDecision && !preDecision.allowed) {
    return { status: 'rate_limited', retryAfterSeconds: preDecision.retryAfterSeconds };
  }

  const row = await runtime.orgless(async (db) => {
    const { rows } = await sql<{ auth: RawAuthResult | null }>`
      SELECT ludy_social.api_key_authenticate(${keySha256}) AS auth
    `.execute(db);
    return rows[0]?.auth ?? null;
  });

  if (!row || row.status === 'unauthorized') return { status: 'unauthorized' };
  if (row.status === 'not_found' || !row.orgId || !row.orgSlug || !row.keyId) return { status: 'not_found' };

  const entitlements = await billing.entitlements(row.orgId);
  if (!entitledTo(entitlements, 'social')) {
    return { status: 'not_found' };
  }

  const scopes = Array.isArray(row.scopes)
    ? row.scopes.filter((s): s is SocialApiKeyScope => zSocialApiKeyScope.safeParse(s).success)
    : [];
  const requiredList = Array.isArray(requiredScope) ? requiredScope : [requiredScope];
  if (!requiredList.some((scope) => scopes.includes(scope))) {
    return { status: 'forbidden', requiredScope: requiredList[0] as SocialApiKeyScope };
  }

  const decision = limitKey?.(keySha256);
  if (decision && !decision.allowed) {
    return { status: 'rate_limited', retryAfterSeconds: decision.retryAfterSeconds };
  }

  return { status: 'ok', keySha256, orgId: row.orgId, orgSlug: row.orgSlug, keyId: row.keyId };
}

export async function authenticateSocialApiV1Media(
  runtime: Runtime,
  billing: SignBilling,
  authHeader: string | undefined,
  limitKey?: SignTokenLimiterFn,
  peekLimitKey?: SignTokenLimiterFn,
): Promise<SocialApiV1Outcome<SocialApiV1AuthContext>> {
  const auth = await authenticateApiKey(runtime, billing, authHeader, 'social:media', limitKey, peekLimitKey);
  if (auth.status !== 'ok') return auth;
  return {
    status: 'ok',
    data: {
      keySha256: auth.keySha256,
      orgId: auth.orgId,
      orgSlug: auth.orgSlug,
      keyId: auth.keyId,
    },
  };
}

export async function runSocialApiV1ChannelsList(
  runtime: Runtime,
  billing: SignBilling,
  authHeader: string | undefined,
  limitKey?: SignTokenLimiterFn,
  peekLimitKey?: SignTokenLimiterFn,
): Promise<SocialApiV1Outcome<{ items: unknown[] }>> {
  const auth = await authenticateApiKey(runtime, billing, authHeader, 'social:read', limitKey, peekLimitKey);
  if (auth.status !== 'ok') return auth;

  const res = await runtime.orgless(async (db) => {
    const { rows } = await sql<{ out: RawSqlActionResult }>`
      SELECT ludy_social.api_key_channels_list(${auth.keySha256}) AS out
    `.execute(db);
    return rows[0]?.out;
  });

  if (!res || res.status === 'unauthorized') return { status: 'unauthorized' };
  if (res.status === 'not_found') return { status: 'not_found' };
  if (res.status === 'forbidden') return { status: 'forbidden', requiredScope: 'social:read' };
  if (res.status === 'error') throwActionError(res);

  return { status: 'ok', data: { items: Array.isArray(res.items) ? res.items : [] } };
}

export async function runSocialApiV1ChannelSetsList(
  runtime: Runtime,
  billing: SignBilling,
  authHeader: string | undefined,
  limitKey?: SignTokenLimiterFn,
  peekLimitKey?: SignTokenLimiterFn,
): Promise<SocialApiV1Outcome<{ items: unknown[] }>> {
  const auth = await authenticateApiKey(runtime, billing, authHeader, 'social:read', limitKey, peekLimitKey);
  if (auth.status !== 'ok') return auth;

  const res = await runtime.orgless(async (db) => {
    const { rows } = await sql<{ out: RawSqlActionResult }>`
      SELECT ludy_social.api_key_channel_sets_list(${auth.keySha256}) AS out
    `.execute(db);
    return rows[0]?.out;
  });

  if (!res || res.status === 'unauthorized') return { status: 'unauthorized' };
  if (res.status === 'not_found') return { status: 'not_found' };
  if (res.status === 'forbidden') return { status: 'forbidden', requiredScope: 'social:read' };
  if (res.status === 'error') throwActionError(res);

  return { status: 'ok', data: { items: Array.isArray(res.items) ? res.items : [] } };
}

export type SocialApiV1MediaBodySource =
  | {
      kind: 'buffer';
      readBuffer: () => Promise<{ filename: string; bytes: Uint8Array }>;
    }
  | {
      kind: 'video_stream';
      filename: string;
      declaredLength: number | null;
      hasTransferEncoding?: boolean | undefined;
      source: AsyncIterable<Uint8Array> | null;
    };

export async function runSocialApiV1MediaUpload(
  runtime: Runtime,
  billing: SignBilling,
  store: BlobStore,
  authHeader: string | undefined,
  bodySource: SocialApiV1MediaBodySource,
  options: {
    socialVideoMaxBytes: number;
    uploadLimitBytes: string;
    billingSnapshot?: SocialApiV1BillingSnapshotPort | undefined;
    preAuth?: SocialApiV1AuthContext | undefined;
    acquireSlot?: ((keyId: string) => (() => void) | null) | undefined;
    limitKey?: SignTokenLimiterFn | undefined;
    peekLimitKey?: SignTokenLimiterFn | undefined;
  },
): Promise<SocialApiV1Outcome<SocialApiV1MediaResult>> {
  const auth = options.preAuth
    ? { status: 'ok' as const, ...options.preAuth }
    : await authenticateApiKey(
        runtime,
        billing,
        authHeader,
        'social:media',
        options.limitKey,
        options.peekLimitKey,
      );
  if (auth.status !== 'ok') return auth;

  const release = options.acquireSlot ? options.acquireSlot(auth.keyId) : () => undefined;
  if (!release) {
    throw new DomainError('UPLOAD_BUSY', 503, 'Server is busy processing uploads; please retry shortly');
  }

  const callMediaAdmit = async (sizeBytes: number, sha256: string | null): Promise<RawSqlActionResult | undefined> => {
    const storageQuota = await resolveSoftHardQuota(toQuotaReader(options.billingSnapshot), auth.orgId, 'storageBytes');
    const storageHardCfg = storageQuota && storageQuota.hard !== null ? String(storageQuota.hard) : '';
    const storageSoftCfg = storageQuota && storageQuota.soft !== null ? String(storageQuota.soft) : '';
    return runtime.orgless(async (db) => {
      if (storageHardCfg !== '' || storageSoftCfg !== '') {
        const { rows } = await sql<{ out: RawSqlActionResult }>`
          WITH _cfg AS MATERIALIZED (
            SELECT
              pg_catalog.set_config('ludy_billing.storage_quota_hard', ${storageHardCfg}, true) AS _h,
              pg_catalog.set_config('ludy_billing.storage_quota_soft', ${storageSoftCfg}, true) AS _s
          )
          SELECT ludy_social.api_key_media_admit(
            ${auth.keySha256}::text,
            ${sizeBytes}::bigint,
            ${sha256}::text,
            ${options.uploadLimitBytes}::bigint
          ) AS out
          FROM _cfg
        `.execute(db);
        return rows[0]?.out;
      }
      const { rows } = await sql<{ out: RawSqlActionResult }>`
        SELECT ludy_social.api_key_media_admit(
          ${auth.keySha256}::text,
          ${sizeBytes}::bigint,
          ${sha256}::text,
          ${options.uploadLimitBytes}::bigint
        ) AS out
      `.execute(db);
      return rows[0]?.out;
    });
  };

  try {
    if (bodySource.kind === 'video_stream') {
      const { filename, declaredLength, hasTransferEncoding, source } = bodySource;
      const cap = options.socialVideoMaxBytes;
      if (hasTransferEncoding || declaredLength === null) {
        throw new DomainError('BAD_REQUEST', 400, 'Direct video uploads require a valid Content-Length header');
      }
      if (!Number.isSafeInteger(declaredLength) || declaredLength < 1 || !source) {
        throw new DomainError('NO_FILE', 400, 'Empty file');
      }
      if (declaredLength > cap) {
        throw new DomainError('TOO_LARGE', 413, `${filename} exceeds ${sizeText(cap)}`);
      }

      const probe = createVideoStreamProbe();
      const iterator = source[Symbol.asyncIterator]();
      const heldLeading: Uint8Array[] = [];
      let total = 0;
      let streamDone = false;

      const nextPiece = async (): Promise<IteratorResult<Uint8Array>> => {
        try {
          return await iterator.next();
        } catch (error) {
          if (error instanceof BlobTooLargeError) {
            throw new DomainError('TOO_LARGE', 413, `${filename} exceeds ${sizeText(cap)}`);
          }
          throw error;
        }
      };

      const pushLeading = (piece: Uint8Array) => {
        if (piece.byteLength === 0) return;
        total += piece.byteLength;
        if (total > cap) throw new DomainError('TOO_LARGE', 413, `${filename} exceeds ${sizeText(cap)}`);
        if (total > declaredLength) {
          throw new DomainError('BAD_REQUEST', 400, `Upload body exceeded declared Content-Length (${declaredLength} bytes)`);
        }
        heldLeading.push(piece);
        probe.push(piece);
      };

      try {
        while (probe.status() === 'pending') {
          const step = await nextPiece();
          if (step.done) {
            streamDone = true;
            break;
          }
          pushLeading(step.value);
          if (probe.status() === 'invalid') {
            throw new DomainError('UNSUPPORTED_TYPE', 415, `${filename}: only video/mp4, video/quicktime, image/jpeg, and image/png are accepted`);
          }
        }
        if (total === 0) throw new DomainError('NO_FILE', 400, 'Empty file');
        const detected = probe.status();
        if (detected !== 'video/mp4' && detected !== 'video/quicktime') {
          throw new DomainError('UNSUPPORTED_TYPE', 415, `${filename}: only video/mp4, video/quicktime, image/jpeg, and image/png are accepted`);
        }

        const admit = await callMediaAdmit(declaredLength, null);
        if (!admit || admit.status === 'unauthorized') return { status: 'unauthorized' };
        if (admit.status === 'not_found') return { status: 'not_found' };
        if (admit.status === 'forbidden') return { status: 'forbidden', requiredScope: 'social:media' };
        if (admit.status === 'error') throwActionError(admit);

        const write = await stagedWriteFor(store, `org/${auth.orgId}`);
        try {
          for (const piece of heldLeading) {
            await write.write(piece);
          }
          heldLeading.length = 0;
          while (!streamDone) {
            const step = await nextPiece();
            if (step.done) break;
            const piece = step.value;
            if (piece.byteLength === 0) continue;
            total += piece.byteLength;
            if (total > cap) throw new DomainError('TOO_LARGE', 413, `${filename} exceeds ${sizeText(cap)}`);
            if (total > declaredLength) {
              throw new DomainError('BAD_REQUEST', 400, `Upload body exceeded declared Content-Length (${declaredLength} bytes)`);
            }
            probe.push(piece);
            await write.write(piece);
          }
          if (total !== declaredLength) {
            throw new DomainError('BAD_REQUEST', 400, `Upload body size (${total}) did not match declared Content-Length (${declaredLength})`);
          }
          const probed = probe.finish();
          const contentType = probed.contentType;
          if (!contentType) {
            throw new DomainError('UNSUPPORTED_TYPE', 415, `${filename}: only video/mp4, video/quicktime, image/jpeg, and image/png are accepted`);
          }
          if (probed.moovTooLarge) {
            throw new DomainError('UNSUPPORTED_TYPE', 415, `${filename}: video metadata header is too large`);
          }
          if (probed.durationMs === null || probed.durationMs === 0) {
            throw new DomainError('UNSUPPORTED_TYPE', 415, `${filename}: could not determine video duration`);
          }
          if (!probed.hasVideoTrack) {
            throw new DomainError('UNSUPPORTED_TYPE', 415, `${filename}: file has no video track`);
          }
          if (probed.durationMs > MAX_SOCIAL_VIDEO_MS) {
            throw new DomainError('VIDEO_TOO_LONG', 422, `${filename}: video exceeds the 3-hour maximum duration`);
          }
          const stored = await write.commit(({ sha256 }) => fileKey(auth.orgId, sha256), contentType);
          const recorded = await runtime.orgless(async (db) => {
            const { rows } = await sql<{ out: RawSqlActionResult }>`
              SELECT ludy_social.api_key_media_record(
                ${auth.keySha256}::text,
                ${safeFilename(filename, contentType)}::text,
                ${contentType}::text,
                ${stored.size}::bigint,
                ${stored.sha256}::text,
                ${stored.key}::text,
                ${stored.generation}::text,
                ${probed.durationMs}::integer,
                ${null}::integer,
                ${null}::integer
              ) AS out
            `.execute(db);
            return rows[0]?.out;
          });
          if (!recorded || recorded.status === 'unauthorized') return { status: 'unauthorized' };
          if (recorded.status === 'not_found') return { status: 'not_found' };
          if (recorded.status === 'forbidden') return { status: 'forbidden', requiredScope: 'social:media' };
          if (recorded.status === 'error') throwActionError(recorded);
          if (!recorded.fileId || !recorded.mime) {
            throw new DomainError('INTERNAL', 500, 'Could not record media file');
          }
          return {
            status: 'ok',
            data: {
              fileId: recorded.fileId,
              mime: recorded.mime,
              sizeBytes: Number(recorded.sizeBytes ?? stored.size),
              width: recorded.width ?? null,
              height: recorded.height ?? null,
              durationMs: recorded.durationMs ?? probed.durationMs,
              duplicate: Boolean(recorded.duplicate),
            },
          };
        } catch (error) {
          await write.abort().catch(() => undefined);
          throw error;
        }
      } finally {
        await iterator.return?.().catch(() => undefined);
      }
    }

    const { filename, bytes } = await bodySource.readBuffer();
    if (bytes.byteLength === 0) {
      throw new DomainError('NO_FILE', 400, 'Empty file');
    }

    const video = sniffVideo(bytes);
    const type = video ?? sniffType(bytes);
    let contentType: string;
    let durationMs: number | null = null;
    let size: ImageSize | null = null;

    if (video) {
      if (bytes.byteLength > options.socialVideoMaxBytes) {
        throw new DomainError('TOO_LARGE', 413, `${filename} exceeds ${sizeText(options.socialVideoMaxBytes)}`);
      }
      const ms = videoDurationMs(bytes);
      if (ms === null || ms === 0) {
        throw new DomainError('UNSUPPORTED_TYPE', 415, `${filename}: could not determine video duration`);
      }
      if (!hasVideoTrack(bytes)) {
        throw new DomainError('UNSUPPORTED_TYPE', 415, `${filename}: file has no video track`);
      }
      if (ms > MAX_SOCIAL_VIDEO_MS) {
        throw new DomainError('VIDEO_TOO_LONG', 422, `${filename}: video exceeds the 3-hour maximum duration`);
      }
      durationMs = ms;
      contentType = video;
    } else if (type && ALLOWED_API_IMAGE_TYPES.includes(type)) {
      if (bytes.byteLength > MAX_UPLOAD_BYTES) {
        throw new DomainError('TOO_LARGE', 413, `${filename} exceeds 25 MB`);
      }
      size = imageSize(bytes, type);
      contentType = type;
    } else {
      throw new DomainError(
        'UNSUPPORTED_TYPE',
        415,
        `${filename}: only video/mp4, video/quicktime, image/jpeg, and image/png are accepted`,
      );
    }

    const sha256 = sha256Hex(bytes);
    const storageKey = fileKey(auth.orgId, sha256);

    const admit = await callMediaAdmit(bytes.byteLength, sha256);
    if (!admit || admit.status === 'unauthorized') return { status: 'unauthorized' };
    if (admit.status === 'not_found') return { status: 'not_found' };
    if (admit.status === 'forbidden') return { status: 'forbidden', requiredScope: 'social:media' };
    if (admit.status === 'error') throwActionError(admit);

    const generation = await putFile(store, storageKey, bytes, contentType, sha256);
    const recorded = await runtime.orgless(async (db) => {
      const { rows } = await sql<{ out: RawSqlActionResult }>`
        SELECT ludy_social.api_key_media_record(
          ${auth.keySha256}::text,
          ${safeFilename(filename, contentType)}::text,
          ${contentType}::text,
          ${bytes.byteLength}::bigint,
          ${sha256}::text,
          ${storageKey}::text,
          ${generation}::text,
          ${durationMs}::integer,
          ${size?.width ?? null}::integer,
          ${size?.height ?? null}::integer
        ) AS out
      `.execute(db);
      return rows[0]?.out;
    });
    if (!recorded || recorded.status === 'unauthorized') return { status: 'unauthorized' };
    if (recorded.status === 'not_found') return { status: 'not_found' };
    if (recorded.status === 'forbidden') return { status: 'forbidden', requiredScope: 'social:media' };
    if (recorded.status === 'error') throwActionError(recorded);
    if (!recorded.fileId || !recorded.mime) {
      throw new DomainError('INTERNAL', 500, 'Could not record media file');
    }

    return {
      status: 'ok',
      data: {
        fileId: recorded.fileId,
        mime: recorded.mime,
        sizeBytes: Number(recorded.sizeBytes ?? bytes.byteLength),
        width: recorded.width ?? size?.width ?? null,
        height: recorded.height ?? size?.height ?? null,
        durationMs: recorded.durationMs ?? durationMs,
        duplicate: Boolean(recorded.duplicate),
      },
    };
  } finally {
    release();
  }
}

function requiredScopeForPostBody(rawBody: unknown): SocialApiKeyScope | readonly SocialApiKeyScope[] {
  if (isPlainObject(rawBody)) {
    if (rawBody.publishMode === 'draft') return 'social:draft';
    if (rawBody.publishMode === 'schedule' || rawBody.publishMode === 'immediate') return 'social:publish';
  }
  return ['social:draft', 'social:publish'];
}

function buildPostRequestHash(input: SocialApiV1PostCreateInput): string {
  return sha256Hex(
    canonicalJson({
      channelSetId: input.channelSetId ?? null,
      connectionIds: input.connectionIds ?? null,
      title: input.title ?? null,
      body: input.body,
      linkUrl: input.linkUrl ?? null,
      timeZone: input.timeZone ?? null,
      mediaFileIds: input.mediaFileIds ?? null,
      coverFileId: input.coverFileId ?? null,
      publishMode: input.publishMode,
      scheduledAt: input.scheduledAt ?? null,
      perProviderSettings: input.perProviderSettings ?? null,
    }),
  );
}

export async function runSocialApiV1PostCreate(
  runtime: Runtime,
  billing: SignBilling,
  authHeader: string | undefined,
  headerIdempotencyKey: string | undefined,
  rawBody: unknown,
  limitKey?: SignTokenLimiterFn,
  peekLimitKey?: SignTokenLimiterFn,
): Promise<SocialApiV1Outcome<SocialApiV1PostCreateResult>> {
  const auth = await authenticateApiKey(
    runtime,
    billing,
    authHeader,
    requiredScopeForPostBody(rawBody),
    limitKey,
    peekLimitKey,
  );
  if (auth.status !== 'ok') return auth;

  const parsed = zSocialApiV1PostCreateInput.safeParse(rawBody);
  if (!parsed.success) {
    throw new DomainError('VALIDATION', 422, parsed.error.issues[0]?.message ?? 'Invalid request payload');
  }
  const input = parsed.data;

  const headerKey = headerIdempotencyKey?.trim() ?? '';
  const bodyKey = input.idempotencyKey?.trim() ?? '';
  if (headerKey && bodyKey && headerKey !== bodyKey) {
    throw new DomainError('IDEMPOTENCY_KEY_MISMATCH', 422, 'Idempotency-Key header and body idempotencyKey must match');
  }
  const idempotencyKey = headerKey || bodyKey;
  if (!idempotencyKey || idempotencyKey.length > 200) {
    throw new DomainError('IDEMPOTENCY_KEY_REQUIRED', 422, 'A non-empty Idempotency-Key header or idempotencyKey body field is required');
  }

  if (!input.channelSetId && (!input.connectionIds || input.connectionIds.length === 0)) {
    throw new DomainError('VALIDATION', 422, 'At least one target channel is required via channelSetId or connectionIds');
  }

  const mediaFileIds = (input.mediaFileIds ?? []).map((id) => id.toLowerCase());
  if (new Set(mediaFileIds).size !== mediaFileIds.length) {
    throw new DomainError('VALIDATION', 422, 'Duplicate mediaFileIds are not allowed');
  }

  if (input.timeZone !== undefined && !isValidTimeZone(input.timeZone)) {
    throw new DomainError('VALIDATION', 422, 'Invalid IANA timeZone');
  }

  if (input.publishMode === 'schedule' && !input.scheduledAt) {
    throw new DomainError('SCHEDULE_IN_PAST', 422, 'scheduledAt is required when publishMode is schedule');
  }
  if (input.publishMode === 'immediate' && input.scheduledAt) {
    throw new DomainError('VALIDATION', 422, 'scheduledAt must not be set when publishMode is immediate');
  }

  if (input.perProviderSettings) {
    for (const [providerKey, settingsValue] of Object.entries(input.perProviderSettings)) {
      if (!isProvider(providerKey)) {
        throw new DomainError('VALIDATION', 422, `Unknown provider in perProviderSettings: ${providerKey}`);
      }
      if (!isPlainObject(settingsValue)) {
        throw new DomainError('VALIDATION', 422, `perProviderSettings.${providerKey} must be a JSON object`);
      }
      if (Buffer.byteLength(JSON.stringify(settingsValue), 'utf8') > 16_384) {
        throw new DomainError('VALIDATION', 422, `perProviderSettings.${providerKey} exceeds the 16 KB settings limit`);
      }
      if (isPlainObject(settingsValue.cover) && 'fileId' in settingsValue.cover) {
        throw new DomainError('COVER_INVALID', 422, 'Specify video cover images via top-level coverFileId instead of perProviderSettings.cover.fileId');
      }
      const cover = coverOf(settingsValue);
      if (cover && 'fileId' in cover) {
        throw new DomainError('COVER_INVALID', 422, 'Specify video cover images via top-level coverFileId instead of perProviderSettings.cover.fileId');
      }
      if (isPlainObject(settingsValue.linkCard) && 'thumbFileId' in settingsValue.linkCard) {
        throw new DomainError('LINK_CARD_INVALID', 422, 'perProviderSettings.linkCard.thumbFileId is not supported on this endpoint');
      }
      if (linkCardThumbOf(settingsValue) !== null) {
        throw new DomainError('LINK_CARD_INVALID', 422, 'perProviderSettings.linkCard.thumbFileId is not supported on this endpoint');
      }
    }
  }

  const requestSha256 = buildPostRequestHash(input);
  const channelIdsParam = input.connectionIds && input.connectionIds.length > 0 ? input.connectionIds : null;
  const mediaIdsParam = mediaFileIds.length > 0 ? mediaFileIds : null;

  const preflight = await runtime.orgless(async (db) => {
    const { rows } = await sql<{ out: RawSqlActionResult }>`
      SELECT ludy_social.api_key_post_preflight(
        ${auth.keySha256}::text,
        ${input.publishMode}::text,
        ${idempotencyKey}::text,
        ${requestSha256}::text,
        ${input.channelSetId ?? null}::uuid,
        ${channelIdsParam}::uuid[],
        ${mediaIdsParam}::uuid[],
        ${input.coverFileId ?? null}::uuid
      ) AS out
    `.execute(db);
    return rows[0]?.out;
  });

  if (!preflight || preflight.status === 'unauthorized') return { status: 'unauthorized' };
  if (preflight.status === 'not_found') return { status: 'not_found' };
  if (preflight.status === 'forbidden') {
    const scope = preflight.requiredScope && zSocialApiKeyScope.safeParse(preflight.requiredScope).success
      ? (preflight.requiredScope as SocialApiKeyScope)
      : undefined;
    return { status: 'forbidden', requiredScope: scope, code: preflight.code, message: preflight.message };
  }
  if (preflight.status === 'idempotency_conflict') {
    throw new DomainError('IDEMPOTENCY_CONFLICT', 409, 'Idempotency key was already used with a different request payload');
  }
  if (preflight.status === 'replayed' && preflight.response) {
    return { status: 'ok', replayed: true, data: preflight.response };
  }
  if (preflight.status === 'error') throwActionError(preflight);

  if (input.publishMode === 'schedule' && (!input.scheduledAt || Date.parse(input.scheduledAt) <= Date.now())) {
    throw new DomainError('SCHEDULE_IN_PAST', 422, 'scheduledAt must be in the future');
  }

  const channels = Array.isArray(preflight.channels) ? preflight.channels : [];
  const mediaList = Array.isArray(preflight.media) ? preflight.media : [];
  const coverFile = preflight.cover ?? null;
  const bannedWords = Array.isArray(preflight.bannedWords) ? preflight.bannedWords : [];

  if (channels.length === 0) {
    throw new DomainError('CHANNEL_NOT_FOUND', 404, 'No active target channels found');
  }

  if (input.perProviderSettings) {
    const targetProviders = new Set(channels.map((ch) => ch.provider));
    for (const providerKey of Object.keys(input.perProviderSettings)) {
      if (!targetProviders.has(providerKey)) {
        throw new DomainError(
          'VALIDATION',
          422,
          `perProviderSettings.${providerKey} does not match any resolved target channel`,
        );
      }
    }
  }

  if (coverFile) {
    if (!COVER_IMAGE_TYPES.includes(coverFile.mime)) {
      throw new DomainError('COVER_TYPE_UNSUPPORTED', 422, 'Cover image must be a JPEG or PNG file');
    }
    const isSingleVideo = mediaList.length === 1 && mediaKindOf(mediaList[0]!.mime) === 'video';
    if (!isSingleVideo) {
      throw new DomainError('COVER_NEEDS_VIDEO', 422, 'coverFileId is only supported on posts with a single video');
    }
  }

  const baseContent = {
    body: input.body,
    title: input.title ?? null,
    linkUrl: input.linkUrl ?? null,
  };
  const validationMedia = mediaList.map((m) => ({
    kind: mediaKindOf(m.mime),
    mime: m.mime,
    sizeBytes: Number(m.sizeBytes),
    durationSeconds: m.durationMs === null ? null : Number(m.durationMs) / 1000,
    width: m.width,
    height: m.height,
  }));
  const mediaForHash = mediaList.map((m) => ({
    fileId: m.fileId,
    generation: m.generation,
    altText: null as string | null,
  }));
  const mediaForSnapshot = mediaList.map((m) => ({
    file_id: m.fileId,
    generation: m.generation,
    alt_text: null as string | null,
  }));

  const publishAt =
    input.publishMode === 'schedule' && input.scheduledAt
      ? new Date(input.scheduledAt)
      : new Date();
  const budget = bannedBudget();
  const variantsPayload: Array<{
    connectionId: string;
    provider: Provider;
    title: string | null;
    settings: Record<string, unknown>;
    contentHash: string;
    snapshot: Record<string, unknown>;
  }> = [];

  for (const ch of channels) {
    if (!isProvider(ch.provider)) {
      throw new DomainError('CHANNEL_PROVIDER_UNSUPPORTED', 422, `Unsupported channel provider: ${ch.provider}`);
    }
    const provider: Provider = ch.provider;
    const providerInput = input.perProviderSettings?.[provider];
    const rawSettings: Record<string, unknown> = providerInput ? { ...providerInput } : {};

    if (coverFile) {
      const postType = postTypeOf(rawSettings);
      const supportsImageCover =
        Boolean(COVER_RULES[provider]?.includes('image')) &&
        !(REEL_COVER_REFUSED.has(provider) && postType === 'reel') &&
        postType !== 'story';
      if (supportsImageCover && rawSettings.cover === undefined) {
        const maxBytes = COVER_IMAGE_MAX_BYTES[provider];
        if (maxBytes !== undefined && Number(coverFile.sizeBytes) > maxBytes) {
          throw new DomainError(
            'COVER_TOO_LARGE',
            422,
            `Cover image exceeds maximum size (${Math.floor(maxBytes / 1_048_576)} MB) for ${provider}`,
            { provider, limit: maxBytes, actual: Number(coverFile.sizeBytes) },
          );
        }
        rawSettings.cover = { fileId: coverFile.fileId.toLowerCase() };
      }
    }

    const settings: Record<string, unknown> = { ...withChannelSignature(rawSettings, ch.signature ?? undefined) };
    const acceptsTitle =
      CAPABILITIES[provider].title !== null ||
      videoTitleRule(provider, settings, validationMedia) !== null ||
      isDiscordForum(provider, settings);
    const titleOverride =
      channels.length > 1 && baseContent.title !== null && baseContent.title.trim() !== '' && !acceptsTitle
        ? ''
        : null;
    const content = effectiveContent(baseContent, { body: null, title: titleOverride, linkUrl: null }, false, settings);
    const issues = validateVariant({
      provider,
      body: content.body,
      title: content.title,
      linkUrl: content.linkUrl,
      media: validationMedia,
      settings,
    });

    const blockingIssues =
      input.publishMode === 'draft'
        ? issues.filter((issue) => DRAFT_REFUSED_ISSUES.has(issue.code))
        : issues;
    if (blockingIssues.length > 0) {
      throw new DomainError(
        'VALIDATION',
        422,
        `Variant validation failed for ${provider}: ${blockingIssues[0]!.code}`,
        { provider, connectionId: ch.id, issues: blockingIssues },
      );
    }

    if (input.publishMode !== 'draft') {
      const fit = removeAtFit(provider, settings, publishAt);
      if (fit?.problem === 'too_soon') {
        throw new DomainError(
          'REMOVE_AT_BEFORE_PUBLISH',
          422,
          `removeAt must be at least ${REMOVE_AT_MIN_GAP_MS / 60_000} minutes after publish time`,
          { connectionId: ch.id },
        );
      }
      if (fit?.problem === 'too_late') {
        throw new DomainError(
          'REMOVE_AT_TOO_LATE',
          422,
          `removeAt must be within ${fit.hours} hours after publish time`,
          { connectionId: ch.id, limit: fit.hours },
        );
      }

      const channelWords = wordsForChannel(bannedWords, ch.id);
      if (channelWords.length > 0) {
        try {
          const matches = findBannedInTexts(variantTexts(content, settings), channelWords, budget);
          const blocked = matches.filter((m) => m.level === 'block');
          if (blocked.length > 0) {
            throw new DomainError(
              'BANNED_WORDS',
              422,
              `Post contains blocked phrase(s) for ${provider}`,
              { provider, connectionId: ch.id, phrases: blocked.map((m) => m.phrase) },
            );
          }
        } catch (error) {
          if (error instanceof BannedWordsTooComplex) {
            throw new DomainError('BANNED_WORDS_TOO_COMPLEX', 422, 'Post content is too complex to validate against banned words');
          }
          throw error;
        }
      }
    }

    let variantHash: string;
    try {
      variantHash = contentHash([
        {
          channelConnectionId: ch.id,
          provider,
          body: content.body,
          title: content.title,
          linkUrl: content.linkUrl,
          media: mediaForHash,
          settings,
        },
      ]);
    } catch {
      throw new DomainError('VALIDATION', 422, `Unsupported JSON value in settings for ${provider}`);
    }

    variantsPayload.push({
      connectionId: ch.id,
      provider,
      title: titleOverride,
      settings,
      contentHash: variantHash,
      snapshot: {
        provider,
        channel_connection_id: ch.id,
        body: content.body,
        title: content.title,
        link_url: content.linkUrl,
        media: mediaForSnapshot,
        settings,
      },
    });
  }

  const mediaPayload = mediaList.map((m) => ({ fileId: m.fileId, altText: null }));
  const created = await runtime.orgless(async (db) => {
    const { rows } = await sql<{ out: RawSqlActionResult }>`
      SELECT ludy_social.api_key_post_create(
        ${auth.keySha256}::text,
        ${idempotencyKey}::text,
        ${requestSha256}::text,
        ${input.publishMode}::text,
        ${input.body}::text,
        ${input.title ?? null}::text,
        ${input.linkUrl ?? null}::text,
        ${input.timeZone ?? null}::text,
        ${input.scheduledAt ?? null}::timestamptz,
        ${JSON.stringify(mediaPayload)}::jsonb,
        ${JSON.stringify(variantsPayload)}::jsonb,
        ${input.coverFileId ?? null}::uuid
      ) AS out
    `.execute(db);
    return rows[0]?.out;
  });

  if (!created || created.status === 'unauthorized') return { status: 'unauthorized' };
  if (created.status === 'not_found') return { status: 'not_found' };
  if (created.status === 'forbidden') {
    const scope = created.requiredScope && zSocialApiKeyScope.safeParse(created.requiredScope).success
      ? (created.requiredScope as SocialApiKeyScope)
      : undefined;
    return { status: 'forbidden', requiredScope: scope, code: created.code, message: created.message };
  }
  if (created.status === 'idempotency_conflict') {
    throw new DomainError('IDEMPOTENCY_CONFLICT', 409, 'Idempotency key was already used with a different request payload');
  }
  if (created.status === 'error') throwActionError(created);
  if (!created.response) {
    throw new DomainError('INTERNAL', 500, 'Could not create post');
  }

  return { status: 'ok', replayed: Boolean(created.replayed), data: created.response };
}

export async function runSocialApiV1PostGet(
  runtime: Runtime,
  billing: SignBilling,
  authHeader: string | undefined,
  postId: string,
  limitKey?: SignTokenLimiterFn,
  peekLimitKey?: SignTokenLimiterFn,
): Promise<SocialApiV1Outcome<{ post: Record<string, unknown> }>> {
  const auth = await authenticateApiKey(runtime, billing, authHeader, 'social:read', limitKey, peekLimitKey);
  if (auth.status !== 'ok') return auth;
  if (!UUID_RE.test(postId)) return { status: 'not_found' };

  const res = await runtime.orgless(async (db) => {
    const { rows } = await sql<{ out: RawSqlActionResult }>`
      SELECT ludy_social.api_key_post_get(${auth.keySha256}, ${postId}::uuid) AS out
    `.execute(db);
    return rows[0]?.out;
  });

  if (!res || res.status === 'unauthorized') return { status: 'unauthorized' };
  if (res.status === 'not_found' || res.status === 'post_not_found') return { status: 'not_found' };
  if (res.status === 'forbidden') return { status: 'forbidden', requiredScope: 'social:read' };
  if (res.status === 'error') throwActionError(res);
  if (!res.post) return { status: 'not_found' };

  return { status: 'ok', data: { post: res.post } };
}
