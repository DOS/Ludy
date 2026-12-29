// SPDX-License-Identifier: AGPL-3.0-only
// Authenticated HTTP routes for first-party user profile avatars (#13783):
// - POST /api/me/avatar: self-only raster image upload (JPEG/PNG/WebP, <= 2 MiB), magic-byte verified,
//   EXIF/GPS/XMP/IPTC/comment metadata stripped via stripSiteLogPhotoMetadata before hashing & storing,
//   then recorded atomically as source 'user_avatar' via kernel.member.avatar.set (works for viewer role too).
// - DELETE /api/me/avatar: self-only removal via kernel.member.avatar.clear.
// - GET /api/org/members/:userId/avatar: org-scoped verified raster read (active org members only,
//   cross-org denied with 404/403, strict sandbox CSP + nosniff + private, no-store).
import type { Context, Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { MAX_USER_AVATAR_BYTES, USER_AVATAR_TYPES, zId } from '@ludy/kernel-contract';
import type { MemberAvatarFile } from '@ludy/kernel';
import { DomainError, fileKey, sha256Hex, type BlobStore, type Runtime } from '@ludy/kernel-runtime';
import { actorOf, type AuthUser } from './auth.ts';
import type { ConcurrencyLimiter } from './concurrency.ts';
import { stripSiteLogPhotoMetadata, type SiteLogPhotoMime } from './image-metadata-strip.ts';
import { imageSize, type ImageSize } from './media-probe.ts';
import { safeFilename, sniffType } from './sniff.ts';

const AVATAR_BODY_LIMIT = MAX_USER_AVATAR_BYTES + 64 * 1024;
const AVATAR_CSP = "default-src 'none'; sandbox";

function isAvatarMime(mime: string | null): mime is SiteLogPhotoMime {
  return mime !== null && (USER_AVATAR_TYPES as readonly string[]).includes(mime);
}

export interface UserAvatarRouteDeps {
  runtime: Runtime;
  store: BlobStore;
  directUploads: ConcurrencyLimiter;
  busy: (c: Context) => DomainError;
  readOrgHeader: (c: Context) => string | null;
  resolveOrg: (runtime: Runtime, user: AuthUser, orgHeader: string | null) => Promise<string>;
  assertUploadOrigin: (c: Context) => void;
  admitUploadBytes: (user: AuthUser, orgId: string, sizeBytes: number, sha256?: string) => Promise<{ counted: boolean }>;
  putFile: (store: BlobStore, key: string, bytes: Uint8Array, contentType: string, sha256: string) => Promise<string>;
  readVerified: (store: BlobStore, ref: { key: string; generation: string | null; sha256: string }, maxBytes?: number) => Promise<Uint8Array>;
  problem: (c: Context, error: unknown) => Response;
}

export function mountUserAvatarRoutes(
  app: Hono<{ Variables: { user: AuthUser } }>,
  deps: UserAvatarRouteDeps,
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
    putFile,
    readVerified,
    problem,
  } = deps;

  app.post(
    '/api/me/avatar',
    bodyLimit({
      maxSize: AVATAR_BODY_LIMIT,
      onError: (c) => problem(c, new DomainError('AVATAR_TOO_LARGE', 413, 'Ảnh đại diện vượt quá 2 MB')),
    }),
    async (c) => {
    let release: (() => void) | null = null;
    try {
      const user = c.get('user');
      if (user.extension) {
        throw new DomainError('FORBIDDEN', 403, 'Mã của tiện ích Ludy không được dùng cho việc này', {
          rule: 'extension_scope',
        });
      }
      assertUploadOrigin(c);
      const orgId = await resolveOrg(runtime, user, readOrgHeader(c));
      release = directUploads.tryAcquire(user.userId);
      if (!release) throw busy(c);

      const parsedBody = await c.req.parseBody();
      const rawFile = parsedBody.file;
      if (!(rawFile instanceof File)) {
        throw new DomainError('NO_FILE', 400, 'Chưa chọn ảnh đại diện');
      }
      if (rawFile.size < 1) {
        throw new DomainError('NO_FILE', 400, 'Tệp ảnh rỗng');
      }
      if (rawFile.size > MAX_USER_AVATAR_BYTES) {
        throw new DomainError('AVATAR_TOO_LARGE', 413, 'Ảnh đại diện vượt quá 2 MB');
      }

      const rawBytes = new Uint8Array(await rawFile.arrayBuffer());
      if (rawBytes.byteLength < 1) {
        throw new DomainError('NO_FILE', 400, 'Tệp ảnh rỗng');
      }
      if (rawBytes.byteLength > MAX_USER_AVATAR_BYTES) {
        throw new DomainError('AVATAR_TOO_LARGE', 413, 'Ảnh đại diện vượt quá 2 MB');
      }

      const detected = sniffType(rawBytes);
      if (!isAvatarMime(detected)) {
        throw new DomainError('AVATAR_INVALID_TYPE', 415, 'Ảnh đại diện chỉ nhận tệp JPG, PNG hoặc WebP');
      }

      let cleanBytes: Uint8Array;
      try {
        cleanBytes = stripSiteLogPhotoMetadata(rawBytes, detected);
      } catch (error) {
        if (error instanceof DomainError && error.status === 415) {
          throw new DomainError('AVATAR_INVALID_TYPE', 415, 'Ảnh đại diện không hợp lệ hoặc bị hỏng');
        }
        throw error;
      }

      if (cleanBytes.byteLength < 1 || cleanBytes.byteLength > MAX_USER_AVATAR_BYTES) {
        throw new DomainError('AVATAR_TOO_LARGE', 413, 'Ảnh đại diện vượt quá 2 MB');
      }

      const size: ImageSize | null = imageSize(cleanBytes, detected);
      const sha256 = sha256Hex(cleanBytes);
      const storageKey = fileKey(orgId, sha256);

      await admitUploadBytes(user, orgId, cleanBytes.byteLength, sha256);
      const generation = await putFile(store, storageKey, cleanBytes, detected, sha256);
      const result = await runtime.execute<{ userId: string; avatarFileId: string }>(
        'kernel.member.avatar.set',
        {
          filename: safeFilename(rawFile.name || 'avatar', detected),
          contentType: detected,
          sizeBytes: cleanBytes.byteLength,
          sha256,
          storageKey,
          generation,
          ...(size ? { imageWidth: size.width, imageHeight: size.height } : {}),
        },
        { actor: actorOf(user), orgId },
      );

      c.header('cache-control', 'private, no-store');
      return c.json(result);
    } catch (error) {
      return problem(c, error);
    } finally {
      release?.();
    }
  });

  app.delete('/api/me/avatar', async (c) => {
    try {
      const user = c.get('user');
      if (user.extension) {
        throw new DomainError('FORBIDDEN', 403, 'Mã của tiện ích Ludy không được dùng cho việc này', {
          rule: 'extension_scope',
        });
      }
      assertUploadOrigin(c);
      const orgId = await resolveOrg(runtime, user, readOrgHeader(c));
      const result = await runtime.execute<{ userId: string; avatarFileId: null }>(
        'kernel.member.avatar.clear',
        {},
        { actor: actorOf(user), orgId },
      );
      c.header('cache-control', 'private, no-store');
      return c.json(result);
    } catch (error) {
      return problem(c, error);
    }
  });

  app.get('/api/org/members/:userId/avatar', async (c) => {
    try {
      const user = c.get('user');
      if (user.extension) {
        throw new DomainError('FORBIDDEN', 403, 'Mã của tiện ích Ludy không được dùng cho việc này', {
          rule: 'extension_scope',
        });
      }
      const parsedUserId = zId.safeParse(c.req.param('userId'));
      if (!parsedUserId.success) {
        throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy ảnh đại diện');
      }
      const orgId = await resolveOrg(runtime, user, readOrgHeader(c));
      const file = await runtime.query<MemberAvatarFile>(
        'kernel.member.avatar.get',
        { userId: parsedUserId.data },
        { actor: actorOf(user), orgId },
      );
      if (!isAvatarMime(file.contentType)) {
        throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy ảnh đại diện');
      }
      const bytes = await readVerified(
        store,
        {
          key: file.storageKey,
          generation: file.generation,
          sha256: file.sha256,
        },
        MAX_USER_AVATAR_BYTES,
      );
      const copy = new Uint8Array(bytes.byteLength);
      copy.set(bytes);
      return new Response(copy, {
        headers: {
          'content-type': file.contentType,
          'content-disposition': 'inline',
          'content-security-policy': AVATAR_CSP,
          'x-content-type-options': 'nosniff',
          'cache-control': 'private, no-store',
        },
      });
    } catch (error) {
      return problem(c, error);
    }
  });
}
