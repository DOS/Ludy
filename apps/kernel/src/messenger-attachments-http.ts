// SPDX-License-Identifier: AGPL-3.0-only
// Authenticated HTTP routes for isolated Ludy Messenger file & image attachments (#13802 Slice 2):
// - POST /api/messenger/channels/:channelId/attachments: participant-only draft upload scoped to a
//   non-archived channel the caller can access. Stores blobs under messenger/<org_id>/<attachmentId>
//   (never touching ludy_kernel.file). Enforces bodyLimit (JSON 413), magic-byte MIME sniffing + strict
//   allowlist, dangerous extension blocking, canonical safe extensions, and EXIF/GPS/XMP stripping.
// - DELETE /api/messenger/channels/:channelId/attachments/:fileId: removes an unattached draft owned by caller.
// - GET /api/messenger/channels/:channelId/attachments/:fileId: active-org + channel-membership-gated
//   read verified to belong to a message inside that exact channel, served with strict sandbox CSP,
//   nosniff, private no-store, and inline disposition strictly for verified safe raster images.
import { randomUUID } from 'node:crypto';
import type { Context, Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import {
  MESSENGER_ALLOWED_ATTACHMENT_TYPES,
  MESSENGER_ATTACHMENT_FILENAME_MAX,
  MESSENGER_DOC_MAX_BYTES,
  MESSENGER_GIF_MAX_FRAMES,
  MESSENGER_GIF_MAX_TOTAL_PIXELS,
  MESSENGER_IMAGE_MAX_BYTES,
  MESSENGER_INLINE_IMAGE_MAX_DIMENSION,
  MESSENGER_INLINE_IMAGE_MAX_PIXELS,
  MESSENGER_INLINE_IMAGE_TYPES,
  zId,
  type MessengerAttachmentView,
} from '@ludy/kernel-contract';
import type { MessengerAttachmentDownloadMeta } from '@ludy/mod-messenger';
import {
  BlobNotFoundError,
  DomainError,
  messengerAttachmentKey,
  sha256Hex,
  type BlobStore,
  type Runtime,
} from '@ludy/kernel-runtime';
import {
  classifyAttachmentBytes,
  formatAttachmentContentDisposition,
  readAttachmentUploadRequest,
  sanitizeAttachmentFilename,
} from './attachment-helpers.ts';
import { actorOf, type AuthUser } from './auth.ts';
import type { ConcurrencyLimiter } from './concurrency.ts';
import { stripSiteLogPhotoMetadata, type SiteLogPhotoMime } from './image-metadata-strip.ts';
import { imageSize } from './media-probe.ts';

const MESSENGER_ATTACHMENT_BODY_LIMIT = MESSENGER_DOC_MAX_BYTES + 128 * 1024;
const MESSENGER_ATTACHMENT_CSP = "default-src 'none'; sandbox";
const MAX_GIF_BLOCKS = 100_000;

export interface GifProbeResult {
  width: number;
  height: number;
  frames: number;
  totalFramePixels: number;
  exceeded: null | 'dimensions' | 'frames' | 'frame_pixels' | 'blocks';
}

export interface GifProbeLimits {
  maxDimension?: number;
  maxPixels?: number;
  maxFrames?: number;
  maxTotalPixels?: number;
  maxBlocks?: number;
}

/**
 * Pure bounded GIF87a/GIF89a header and block scanner (#13911).
 * Skips global/local color tables, extension sub-blocks, and image data sub-blocks without decoding pixels,
 * so embedded 0x2C bytes inside comments/extensions are never miscounted as frames.
 */
export function inspectGif(bytes: Uint8Array, limits: GifProbeLimits = {}): GifProbeResult | null {
  if (bytes.byteLength < 13) return null;
  const sig = String.fromCharCode(
    bytes[0] ?? 0,
    bytes[1] ?? 0,
    bytes[2] ?? 0,
    bytes[3] ?? 0,
    bytes[4] ?? 0,
    bytes[5] ?? 0,
  );
  if (sig !== 'GIF87a' && sig !== 'GIF89a') return null;
  const width = (bytes[6] ?? 0) | ((bytes[7] ?? 0) << 8);
  const height = (bytes[8] ?? 0) | ((bytes[9] ?? 0) << 8);
  if (width < 1 || height < 1) return null;

  const maxDimension = limits.maxDimension ?? MESSENGER_INLINE_IMAGE_MAX_DIMENSION;
  const maxPixels = limits.maxPixels ?? MESSENGER_INLINE_IMAGE_MAX_PIXELS;
  const maxFrames = limits.maxFrames ?? MESSENGER_GIF_MAX_FRAMES;
  const maxTotalPixels = limits.maxTotalPixels ?? MESSENGER_GIF_MAX_TOTAL_PIXELS;
  const maxBlocks = limits.maxBlocks ?? MAX_GIF_BLOCKS;

  const packed = bytes[10] ?? 0;
  let offset = 13;
  if ((packed & 0x80) !== 0) {
    offset += 3 * (1 << ((packed & 0x07) + 1));
    if (offset > bytes.byteLength) return null;
  }

  if (width > maxDimension || height > maxDimension || width * height > maxPixels) {
    return { width, height, frames: 0, totalFramePixels: 0, exceeded: 'dimensions' };
  }

  let steps = 0;
  const skipSubBlocks = (): 'ok' | 'invalid' | 'too_many_blocks' => {
    while (true) {
      if (++steps > maxBlocks) return 'too_many_blocks';
      if (offset >= bytes.byteLength) return 'invalid';
      const subLen = bytes[offset++]!;
      if (subLen === 0) return 'ok';
      offset += subLen;
      if (offset > bytes.byteLength) return 'invalid';
    }
  };

  let frames = 0;
  let totalFramePixels = 0;
  const screenPixels = width * height;
  let maxWidth = width;
  let maxHeight = height;
  let sawTrailer = false;

  while (offset < bytes.byteLength) {
    if (++steps > maxBlocks) {
      return { width, height, frames, totalFramePixels, exceeded: 'blocks' };
    }
    const introducer = bytes[offset++]!;
    if (introducer === 0x3b) {
      sawTrailer = true;
      break;
    }
    if (introducer === 0x21) {
      if (offset >= bytes.byteLength) return null;
      offset += 1;
      const skipped = skipSubBlocks();
      if (skipped === 'invalid') return null;
      if (skipped === 'too_many_blocks') {
        return { width, height, frames, totalFramePixels, exceeded: 'blocks' };
      }
      continue;
    }
    if (introducer === 0x2c) {
      if (offset + 9 > bytes.byteLength) return null;
      const frameWidth = (bytes[offset + 4] ?? 0) | ((bytes[offset + 5] ?? 0) << 8);
      const frameHeight = (bytes[offset + 6] ?? 0) | ((bytes[offset + 7] ?? 0) << 8);
      const imgPacked = bytes[offset + 8] ?? 0;
      offset += 9;
      if (frameWidth < 1 || frameHeight < 1) return null;
      if (
        frameWidth > maxDimension ||
        frameHeight > maxDimension ||
        frameWidth * frameHeight > maxPixels
      ) {
        return { width, height, frames: frames + 1, totalFramePixels, exceeded: 'dimensions' };
      }
      frames += 1;
      if (frames > maxFrames) {
        return { width, height, frames, totalFramePixels, exceeded: 'frames' };
      }
      if (frameWidth > maxWidth) maxWidth = frameWidth;
      if (frameHeight > maxHeight) maxHeight = frameHeight;
      totalFramePixels += Math.max(screenPixels, frameWidth * frameHeight);
      if (totalFramePixels > maxTotalPixels) {
        return { width: maxWidth, height: maxHeight, frames, totalFramePixels, exceeded: 'frame_pixels' };
      }
      if ((imgPacked & 0x80) !== 0) {
        offset += 3 * (1 << ((imgPacked & 0x07) + 1));
        if (offset > bytes.byteLength) return null;
      }
      if (offset >= bytes.byteLength) return null;
      offset += 1;
      const skipped = skipSubBlocks();
      if (skipped === 'invalid') return null;
      if (skipped === 'too_many_blocks') {
        return { width, height, frames, totalFramePixels, exceeded: 'blocks' };
      }
      continue;
    }
    return null;
  }

  if (!sawTrailer || frames < 1) return null;
  return { width: maxWidth, height: maxHeight, frames, totalFramePixels, exceeded: null };
}

const ALLOWED_SET: ReadonlySet<string> = new Set(MESSENGER_ALLOWED_ATTACHMENT_TYPES);
const INLINE_IMAGE_SET: ReadonlySet<string> = new Set(MESSENGER_INLINE_IMAGE_TYPES);
const STRIPPABLE_IMAGE_SET: ReadonlySet<string> = new Set(['image/jpeg', 'image/png', 'image/webp']);
const BLOCKED_ACTIVE_EXTENSIONS = /\.(?:svg|svgz|html?|xhtml|xml|xsl|xslt|js|mjs|cjs|jsx|ts|tsx|css|php|phtml|asp|aspx|jsp|sh|bat|cmd|ps1|exe|dll|msi|scr|jar|vbs|vbe|hta|lnk|pif|wsf|wsh|reg|inf)$/i;
const CANONICAL_SAFE_EXT: Readonly<Record<string, string>> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'application/pdf': 'pdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
  'application/zip': 'zip',
  'text/plain': 'txt',
  'text/csv': 'csv',
  'text/markdown': 'md',
};
const BLOCKED_DECLARED_MIMES: ReadonlySet<string> = new Set([
  'image/svg+xml',
  'text/html',
  'application/xhtml+xml',
  'application/xml',
  'text/xml',
  'text/javascript',
  'application/javascript',
  'application/x-javascript',
  'text/css',
  'application/x-sh',
  'application/x-httpd-php',
]);

function normalizeNameForCheck(rawName: string): string {
  // oxlint-disable-next-line no-control-regex
  return rawName.replace(/[\u0000-\u001f\u007f]/g, '').replace(/[.\s]+$/g, '').trim();
}

function isBlockedActiveUpload(filename: string, declaredType: string | null): boolean {
  const declared = (declaredType ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
  if (declared && BLOCKED_DECLARED_MIMES.has(declared)) return true;
  if (BLOCKED_ACTIVE_EXTENSIONS.test(normalizeNameForCheck(filename))) return true;
  return false;
}

function forceCanonicalSafeFilename(rawName: string, contentType: string): string {
  const sanitized = sanitizeAttachmentFilename(rawName || 'dinh-kem', contentType, MESSENGER_ATTACHMENT_FILENAME_MAX);
  const ext = CANONICAL_SAFE_EXT[contentType];
  if (!ext) return sanitized;
  const dot = sanitized.lastIndexOf('.');
  const rawBase = dot > 0 ? sanitized.slice(0, dot) : sanitized;
  const maxBaseLen = Math.max(1, MESSENGER_ATTACHMENT_FILENAME_MAX - ext.length - 1);
  const base = (rawBase.replace(/[.\s]+$/g, '') || 'dinh-kem').slice(0, maxBaseLen);
  return `${base}.${ext}`;
}

function isStrippableImageMime(mime: string): mime is SiteLogPhotoMime {
  return STRIPPABLE_IMAGE_SET.has(mime);
}

export interface MessengerAttachmentRouteDeps {
  runtime: Runtime;
  store: BlobStore;
  directUploads: ConcurrencyLimiter;
  busy: (c: Context) => DomainError;
  readOrgHeader: (c: Context) => string | null;
  resolveOrg: (runtime: Runtime, user: AuthUser, orgHeader: string | null) => Promise<string>;
  assertUploadOrigin: (c: Context) => void;
  admitUploadBytes: (
    user: AuthUser,
    orgId: string,
    sizeBytes: number,
    sha256?: string,
  ) => Promise<{ counted: boolean; storageReservationId?: string }>;
  putFile: (
    store: BlobStore,
    key: string,
    bytes: Uint8Array,
    contentType: string,
    sha256: string,
  ) => Promise<string>;
  readVerified: (
    store: BlobStore,
    ref: { key: string; generation: string | null; sha256: string },
    maxBytes?: number,
  ) => Promise<Uint8Array>;
  problem: (c: Context, error: unknown) => Response;
}

export function mountMessengerAttachmentRoutes(
  app: Hono<{ Variables: { user: AuthUser } }>,
  deps: MessengerAttachmentRouteDeps,
): void {
  const {
    runtime,
    store,
    directUploads,
    busy,
    readOrgHeader,
    resolveOrg,
    assertUploadOrigin,
    admitUploadBytes,
    readVerified,
    problem,
  } = deps;

  const uploadBodyLimit = bodyLimit({
    maxSize: MESSENGER_ATTACHMENT_BODY_LIMIT,
    onError: (c) =>
      problem(
        c,
        new DomainError('ATTACHMENT_TOO_LARGE', 413, 'Tệp đính kèm vượt quá dung lượng cho phép (20 MB)'),
      ),
  });

  app.post('/api/messenger/channels/:channelId/attachments', async (c) => {
    let release: (() => void) | null = null;
    try {
      const user = c.get('user');
      if (user.extension) {
        throw new DomainError('FORBIDDEN', 403, 'Mã của tiện ích Ludy không được dùng cho việc này', {
          rule: 'extension_scope',
        });
      }
      assertUploadOrigin(c);
      if (!runtime.installed('messenger')) {
        throw new DomainError('NOT_FOUND', 404, 'Mô-đun Tin nhắn chưa được bật');
      }
      const parsedChannelId = zId.safeParse(c.req.param('channelId'));
      if (!parsedChannelId.success) {
        throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy kênh');
      }
      const orgId = await resolveOrg(runtime, user, readOrgHeader(c));
      const channelId = parsedChannelId.data.toLowerCase();

      // Authorize channel membership, participant role, and unarchived state AND reserve an upload slot
      // BEFORE bodyLimit buffers any request bytes (matching /api/upload).
      await runtime.query<{ channelId: string }>(
        'messenger.attachment.upload_check',
        { channelId },
        { actor: actorOf(user), orgId },
      );

      release = directUploads.tryAcquire(user.userId);
      if (!release) throw busy(c);

      let response: Response | undefined;
      const limitRes = await uploadBodyLimit(c, async () => {
        const { bytes: rawBytes, rawName, declaredType } = await readAttachmentUploadRequest(
          c.req.raw,
          MESSENGER_DOC_MAX_BYTES,
        );
        if (rawBytes.byteLength < 1) {
          throw new DomainError('NO_FILE', 400, 'Tệp đính kèm rỗng');
        }
        if (isBlockedActiveUpload(rawName, declaredType)) {
          throw new DomainError(
            'UNSUPPORTED_FILE_TYPE',
            415,
            'Không hỗ trợ tệp HTML, SVG, XML, script hoặc CSS trong Tin nhắn',
          );
        }

        const classified = classifyAttachmentBytes(rawBytes, rawName, declaredType);
        if (!ALLOWED_SET.has(classified.contentType)) {
          throw new DomainError(
            'UNSUPPORTED_FILE_TYPE',
            415,
            'Chỉ hỗ trợ ảnh (JPG, PNG, WebP, GIF) và tài liệu an toàn (PDF, DOCX, XLSX, ZIP, TXT, CSV, MD)',
          );
        }

        const contentType = classified.contentType;
        const isImage = INLINE_IMAGE_SET.has(contentType);
        const maxBytes = isImage ? MESSENGER_IMAGE_MAX_BYTES : MESSENGER_DOC_MAX_BYTES;
        if (rawBytes.byteLength > maxBytes) {
          throw new DomainError(
            'ATTACHMENT_TOO_LARGE',
            413,
            isImage ? 'Ảnh đính kèm vượt quá 10 MB' : 'Tệp đính kèm vượt quá 20 MB',
          );
        }

        let finalBytes = rawBytes;
        if (isStrippableImageMime(contentType)) {
          try {
            finalBytes = stripSiteLogPhotoMetadata(rawBytes, contentType);
          } catch (error) {
            if (error instanceof DomainError && error.status === 415) {
              throw new DomainError('UNSUPPORTED_FILE_TYPE', 415, 'Tệp ảnh không hợp lệ hoặc bị hỏng');
            }
            throw error;
          }
        }
        if (finalBytes.byteLength < 1 || finalBytes.byteLength > maxBytes) {
          throw new DomainError(
            'ATTACHMENT_TOO_LARGE',
            413,
            isImage ? 'Ảnh đính kèm vượt quá 10 MB' : 'Tệp đính kèm vượt quá 20 MB',
          );
        }

        let dims: { width: number; height: number } | null = null;
        if (isImage) {
          if (contentType === 'image/gif') {
            const gif = inspectGif(finalBytes);
            if (!gif) {
              throw new DomainError('UNSUPPORTED_FILE_TYPE', 415, 'Tệp ảnh không hợp lệ hoặc bị hỏng');
            }
            if (gif.exceeded === 'frames') {
              throw new DomainError(
                'ATTACHMENT_TOO_LARGE',
                413,
                `Ảnh GIF vượt quá số khung hình cho phép (tối đa ${MESSENGER_GIF_MAX_FRAMES} khung)`,
              );
            }
            if (gif.exceeded === 'frame_pixels') {
              throw new DomainError(
                'ATTACHMENT_TOO_LARGE',
                413,
                `Tổng điểm ảnh các khung GIF vượt quá giới hạn an toàn (tối đa ${MESSENGER_GIF_MAX_TOTAL_PIXELS / 1_000_000} MP)`,
              );
            }
            if (gif.exceeded === 'blocks') {
              throw new DomainError('ATTACHMENT_TOO_LARGE', 413, 'Cấu trúc ảnh GIF quá phức tạp');
            }
            if (gif.exceeded === 'dimensions') {
              throw new DomainError(
                'ATTACHMENT_TOO_LARGE',
                413,
                `Độ phân giải ảnh vượt quá giới hạn an toàn (tối đa ${MESSENGER_INLINE_IMAGE_MAX_PIXELS / 1_000_000} MP / ${MESSENGER_INLINE_IMAGE_MAX_DIMENSION.toLocaleString('vi-VN')} px)`,
              );
            }
            dims = { width: gif.width, height: gif.height };
          } else {
            dims = imageSize(finalBytes, contentType);
            if (!dims) {
              throw new DomainError('UNSUPPORTED_FILE_TYPE', 415, 'Tệp ảnh không hợp lệ hoặc bị hỏng');
            }
            if (
              dims.width > MESSENGER_INLINE_IMAGE_MAX_DIMENSION ||
              dims.height > MESSENGER_INLINE_IMAGE_MAX_DIMENSION ||
              dims.width * dims.height > MESSENGER_INLINE_IMAGE_MAX_PIXELS
            ) {
              throw new DomainError(
                'ATTACHMENT_TOO_LARGE',
                413,
                `Độ phân giải ảnh vượt quá giới hạn an toàn (tối đa ${MESSENGER_INLINE_IMAGE_MAX_PIXELS / 1_000_000} MP / ${MESSENGER_INLINE_IMAGE_MAX_DIMENSION.toLocaleString('vi-VN')} px)`,
              );
            }
          }
        }

        const sanitizedFilename = forceCanonicalSafeFilename(rawName, contentType);
        const sha256 = sha256Hex(finalBytes);
        const attachmentId = randomUUID();
        const storageKey = messengerAttachmentKey(orgId, attachmentId);

        // Per-org daily upload cap (no sha256: isolated table, not in ludy_kernel.file).
        const admitted = await admitUploadBytes(user, orgId, finalBytes.byteLength);
        await store.put(storageKey, finalBytes, contentType);

        let attachment: MessengerAttachmentView;
        try {
          attachment = await runtime.execute<MessengerAttachmentView>(
            'messenger.attachment.create',
            {
              attachmentId,
              channelId,
              filename: sanitizedFilename,
              contentType,
              sizeBytes: finalBytes.byteLength,
              sha256,
              storageKey,
              ...(dims ? { imageWidth: dims.width, imageHeight: dims.height } : {}),
              ...(admitted?.storageReservationId ? { storageReservationId: admitted.storageReservationId } : {}),
            },
            { actor: actorOf(user), orgId },
          );
        } catch (error) {
          await store.delete(storageKey, { retention: 'expire' }).catch((cleanupErr: unknown) => {
            console.error(
              '[messenger-attachments] failed to roll back uploaded blob',
              cleanupErr instanceof Error ? cleanupErr.name : 'error',
            );
          });
          throw error;
        }

        c.header('cache-control', 'private, no-store');
        response = c.json({ attachment }, 201);
      });
      return response ?? (limitRes instanceof Response ? limitRes : c.res);
    } catch (error) {
      return problem(c, error);
    } finally {
      release?.();
    }
  });

  app.delete('/api/messenger/channels/:channelId/attachments/:fileId', async (c) => {
    try {
      const user = c.get('user');
      if (user.extension) {
        throw new DomainError('FORBIDDEN', 403, 'Mã của tiện ích Ludy không được dùng cho việc này', {
          rule: 'extension_scope',
        });
      }
      assertUploadOrigin(c);
      if (!runtime.installed('messenger')) {
        throw new DomainError('NOT_FOUND', 404, 'Mô-đun Tin nhắn chưa được bật');
      }
      const parsedChannelId = zId.safeParse(c.req.param('channelId'));
      const parsedFileId = zId.safeParse(c.req.param('fileId'));
      if (!parsedChannelId.success || !parsedFileId.success) {
        throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy tệp nháp');
      }
      const orgId = await resolveOrg(runtime, user, readOrgHeader(c));
      const result = await runtime.execute<{ deleted: boolean; storageKey: string | null }>(
        'messenger.attachment.delete_draft',
        {
          channelId: parsedChannelId.data.toLowerCase(),
          fileId: parsedFileId.data.toLowerCase(),
        },
        { actor: actorOf(user), orgId },
      );
      // Durable blob removal is handled by the AFTER DELETE trigger into
      // ludy_messenger.message_attachment_blob_cleanup, drained by sweepMessengerAttachmentBlobs.
      c.header('cache-control', 'private, no-store');
      return c.json({ deleted: result.deleted });
    } catch (error) {
      return problem(c, error);
    }
  });

  app.get('/api/messenger/channels/:channelId/attachments/:fileId', async (c) => {
    try {
      const user = c.get('user');
      if (user.extension) {
        throw new DomainError('FORBIDDEN', 403, 'Mã của tiện ích Ludy không được dùng cho việc này', {
          rule: 'extension_scope',
        });
      }
      if (!runtime.installed('messenger')) {
        throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy tệp đính kèm');
      }
      const parsedChannelId = zId.safeParse(c.req.param('channelId'));
      const parsedFileId = zId.safeParse(c.req.param('fileId'));
      if (!parsedChannelId.success || !parsedFileId.success) {
        throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy tệp đính kèm');
      }
      const orgId = await resolveOrg(runtime, user, readOrgHeader(c));
      const meta = await runtime.query<MessengerAttachmentDownloadMeta>(
        'messenger.attachment.download_meta',
        {
          channelId: parsedChannelId.data.toLowerCase(),
          fileId: parsedFileId.data.toLowerCase(),
        },
        { actor: actorOf(user), orgId },
      );

      if (!ALLOWED_SET.has(meta.contentType)) {
        throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy tệp đính kèm');
      }
      const isInlineImage = INLINE_IMAGE_SET.has(meta.contentType);
      const maxBytes = isInlineImage ? MESSENGER_IMAGE_MAX_BYTES : MESSENGER_DOC_MAX_BYTES;

      let bytes: Uint8Array;
      try {
        bytes = await readVerified(
          store,
          {
            key: meta.storageKey,
            generation: null,
            sha256: meta.sha256,
          },
          maxBytes,
        );
      } catch (error) {
        if (error instanceof BlobNotFoundError) {
          throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy tệp đính kèm');
        }
        throw error;
      }

      const copy = new Uint8Array(bytes.byteLength);
      copy.set(bytes);
      return new Response(copy, {
        status: 200,
        headers: {
          'content-type': meta.contentType,
          'content-length': String(copy.byteLength),
          'content-disposition': formatAttachmentContentDisposition(
            meta.filename,
            isInlineImage ? 'inline' : 'attachment',
          ),
          'content-security-policy': MESSENGER_ATTACHMENT_CSP,
          'x-content-type-options': 'nosniff',
          'cache-control': 'private, no-store',
          'referrer-policy': 'no-referrer',
        },
      });
    } catch (error) {
      return problem(c, error);
    }
  });
}
