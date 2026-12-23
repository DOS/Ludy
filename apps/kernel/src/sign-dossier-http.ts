// SPDX-License-Identifier: AGPL-3.0-only
// Authenticated HTTP ZIP export endpoints for eSign audit dossiers (#5965, Slice 7c-5).
// Enforces GET-only (405 on HEAD), extension-token 403, org resolution, sign MODULE_OFF 404,
// exportSlots concurrency cap (503 EXPORT_BUSY + Retry-After: 2), readVerified integrity + 150 MiB budget,
// and pre-response sign.dossier.export audit logging with sandbox CSP + private, no-store headers.
import type { Context, Hono } from 'hono';
import {
  ORG_HEADER,
  SIGN_DOSSIER_MAX_RAW_BYTES,
  SIGN_ENVELOPE_STATUSES,
  brandSlug,
  zId,
  zSignDossierFilterInput,
  type SignDossierFilterInput,
} from '@ludy/kernel-contract';
import {
  BlobTooLargeError,
  DomainError,
  readVerified,
  sha256Hex,
  type BlobStore,
  type Runtime,
} from '@ludy/kernel-runtime';
import {
  SIGN_KYC_PDF_MAX_PNG_PIXELS,
  buildAuditDossierCsv,
  buildAuditDossierReadme,
  buildAuditReadinessJson,
  buildDossierZipWithManifest,
  buildWatermarkedKycAuditPdf,
  sanitizeZipSegment,
  type DossierZipEntryInput,
  type SignDossierDataResult,
  type WatermarkedKycAttachmentInput,
} from '@ludy/mod-sign';
import { ORG_SLUG, attachmentDisposition } from './attachment.ts';
import { actorOf, type AuthUser } from './auth.ts';
import type { ConcurrencyLimiter } from './concurrency.ts';
import { resolveOrg } from './rpc.ts';

interface SignDossierHttpDeps {
  readonly runtime: Runtime;
  readonly store: BlobStore;
  readonly exportSlots: ConcurrencyLimiter;
  readonly requireAppOn: (orgId: string, module: string) => Promise<boolean>;
  readonly brandName: string;
  readonly problem: (c: Context, error: unknown) => Response;
  readonly held: (bytes: Uint8Array, release: () => void, c: Context) => ReadableStream<Uint8Array>;
}

const EXPORT_BUSY_RETRY_SECONDS = 2;
const ENVELOPE_STATUS_SET = new Set<string>(SIGN_ENVELOPE_STATUSES);

function readOrgSlug(c: Context): string | null {
  const raw = c.req.header(ORG_HEADER);
  if (raw === undefined) return null;
  const trimmed = raw.trim();
  return trimmed === '' ? null : trimmed;
}

function parseBundleQuery(c: Context): SignDossierFilterInput {
  const dateFrom = c.req.query('dateFrom')?.trim() || undefined;
  const dateTo = c.req.query('dateTo')?.trim() || undefined;
  const statusRaw = c.req.query('status')?.trim() || undefined;
  const search = c.req.query('search')?.trim() || undefined;
  const includeConfRaw = c.req.query('includeConfidential')?.trim().toLowerCase();

  let includeConfidential: boolean | undefined;
  if (includeConfRaw === 'true' || includeConfRaw === '1') {
    includeConfidential = true;
  } else if (includeConfRaw === 'false' || includeConfRaw === '0') {
    includeConfidential = false;
  } else if (includeConfRaw !== undefined && includeConfRaw !== '') {
    throw new DomainError('BAD_REQUEST', 400, 'Tham số includeConfidential không hợp lệ');
  }

  if (statusRaw !== undefined && !ENVELOPE_STATUS_SET.has(statusRaw)) {
    throw new DomainError('BAD_REQUEST', 400, 'Tham số trạng thái không hợp lệ');
  }

  const parsed = zSignDossierFilterInput.safeParse({
    ...(dateFrom !== undefined ? { dateFrom } : {}),
    ...(dateTo !== undefined ? { dateTo } : {}),
    ...(statusRaw !== undefined ? { status: statusRaw } : {}),
    ...(search !== undefined ? { search } : {}),
    ...(includeConfidential !== undefined ? { includeConfidential } : {}),
  });
  if (!parsed.success) {
    throw new DomainError('BAD_REQUEST', 400, 'Tham số lọc hồ sơ kiểm toán không hợp lệ');
  }
  return parsed.data;
}

async function buildAndRespondZip(
  c: Context,
  deps: SignDossierHttpDeps,
  options: {
    readonly user: AuthUser;
    readonly orgId: string;
    readonly orgSlug: string | null;
    readonly data: SignDossierDataResult;
    readonly envelopeId?: string;
    readonly filenameParts: ReadonlyArray<string | typeof ORG_SLUG>;
    readonly release: () => void;
  },
): Promise<Response> {
  const { user, orgId, orgSlug, data, release } = options;
  const actor = actorOf(user);

  let remainingRawBytes = SIGN_DOSSIER_MAX_RAW_BYTES;
  const entries: DossierZipEntryInput[] = [];
  const fileManifest: Array<{
    path: string;
    sha256: string | null;
    sizeBytes: number;
    envelopeId: string | null;
    kind: string;
  }> = [];

  const csvText = buildAuditDossierCsv(data.items);
  const csvBytes = Buffer.from(csvText, 'utf8');
  if (csvBytes.byteLength > remainingRawBytes) {
    throw new DomainError(
      'SIGN_DOSSIER_TOO_LARGE',
      413,
      'Tổng dung lượng hồ sơ nén vượt quá giới hạn 150 MiB; hãy thu hẹp bộ lọc',
    );
  }
  remainingRawBytes -= csvBytes.byteLength;
  entries.push({ name: '00-bang-ke-hop-dong.csv', data: csvBytes, compression: 'deflate' });
  fileManifest.push({
    path: '00-bang-ke-hop-dong.csv',
    sha256: sha256Hex(csvBytes),
    sizeBytes: csvBytes.byteLength,
    envelopeId: options.envelopeId ?? null,
    kind: 'csv_index',
  });

  const readinessText = buildAuditReadinessJson(data);
  const readinessBytes = Buffer.from(readinessText, 'utf8');
  if (readinessBytes.byteLength > remainingRawBytes) {
    throw new DomainError(
      'SIGN_DOSSIER_TOO_LARGE',
      413,
      'Tổng dung lượng hồ sơ nén vượt quá giới hạn 150 MiB; hãy thu hẹp bộ lọc',
    );
  }
  remainingRawBytes -= readinessBytes.byteLength;
  entries.push({ name: 'audit-readiness.json', data: readinessBytes, compression: 'deflate' });
  fileManifest.push({
    path: 'audit-readiness.json',
    sha256: sha256Hex(readinessBytes),
    sizeBytes: readinessBytes.byteLength,
    envelopeId: options.envelopeId ?? null,
    kind: 'readiness_json',
  });

  const README_RESERVE_BYTES = 256 * 1024;
  const pendingWatermarkedPdfs: Array<{
    readonly item: SignDossierDataResult['items'][number];
    readonly attachments: WatermarkedKycAttachmentInput[];
  }> = [];

  // Pass 1: pack all original files across all envelopes first so derived watermarked PDFs never starve originals.
  for (const item of data.items) {
    const kycImageAttachments: WatermarkedKycAttachmentInput[] = [];
    for (const file of item.files) {
      if (file.sizeBytes > remainingRawBytes) {
        throw new DomainError(
          'SIGN_DOSSIER_TOO_LARGE',
          413,
          'Tổng dung lượng hồ sơ nén vượt quá giới hạn 150 MiB; hãy thu hẹp bộ lọc',
        );
      }
      let bytes: Uint8Array;
      try {
        bytes = await readVerified(
          deps.store,
          { key: file.storageKey, generation: file.generation, sha256: file.sha256 },
          remainingRawBytes,
        );
      } catch (error) {
        if (error instanceof BlobTooLargeError) {
          throw new DomainError(
            'SIGN_DOSSIER_TOO_LARGE',
            413,
            'Tổng dung lượng hồ sơ nén vượt quá giới hạn 150 MiB; hãy thu hẹp bộ lọc',
          );
        }
        throw error;
      }
      if (bytes.byteLength > remainingRawBytes) {
        throw new DomainError(
          'SIGN_DOSSIER_TOO_LARGE',
          413,
          'Tổng dung lượng hồ sơ nén vượt quá giới hạn 150 MiB; hãy thu hẹp bộ lọc',
        );
      }
      remainingRawBytes -= bytes.byteLength;
      entries.push({ name: file.entryName, data: bytes });
      fileManifest.push({
        path: file.entryName,
        sha256: file.sha256,
        sizeBytes: bytes.byteLength,
        envelopeId: item.envelopeId,
        kind: file.kind,
      });

      if (
        file.kind === 'attachment' &&
        (file.contentType === 'image/png' || file.contentType === 'image/jpeg')
      ) {
        kycImageAttachments.push({
          filename: file.filename,
          contentType: file.contentType,
          sha256: file.sha256,
          fieldLabel: file.fieldLabel ?? null,
          signerName: file.signerName ?? null,
          bytes,
        });
      }
    }

    if (kycImageAttachments.length > 0) {
      pendingWatermarkedPdfs.push({ item, attachments: kycImageAttachments });
    }
  }

  // Pass 2: append optional watermarked KYC evidence PDFs only while headroom (excluding README reserve) remains.
  const pngPixelBudget = { remaining: SIGN_KYC_PDF_MAX_PNG_PIXELS };
  for (const pending of pendingWatermarkedPdfs) {
    const availableForDerived = remainingRawBytes - README_RESERVE_BYTES;
    if (availableForDerived <= 0) break;
    const minJpegBytes = pending.attachments.reduce(
      (sum, att) => sum + (att.contentType === 'image/jpeg' ? att.bytes.byteLength : 0),
      0,
    );
    if (minJpegBytes > availableForDerived) continue;
    const watermarkedPdf = buildWatermarkedKycAuditPdf({
      envelopeId: pending.item.envelopeId,
      envelopeTitle: pending.item.readiness.title,
      certificateCode: pending.item.readiness.certificateCode,
      signingDateIso: pending.item.readiness.completedAt ?? pending.item.readiness.sentAt ?? data.generatedAt,
      locale: 'vi',
      attachments: pending.attachments,
      pngPixelBudget,
    });
    if (watermarkedPdf.byteLength <= remainingRawBytes - README_RESERVE_BYTES) {
      remainingRawBytes -= watermarkedPdf.byteLength;
      const pdfEntryPath =
        data.mode === 'bundle'
          ? `${pending.item.folderName}/attachments/kyc-attachments-watermarked.pdf`
          : 'attachments/kyc-attachments-watermarked.pdf';
      entries.push({ name: pdfEntryPath, data: watermarkedPdf, compression: 'store' });
      fileManifest.push({
        path: pdfEntryPath,
        sha256: sha256Hex(watermarkedPdf),
        sizeBytes: watermarkedPdf.byteLength,
        envelopeId: pending.item.envelopeId,
        kind: 'kyc_watermarked_pdf',
      });
    }
  }

  const readmeText = buildAuditDossierReadme({
    mode: data.mode,
    generatedAt: data.generatedAt,
    items: data.items,
    fileManifest,
  });
  const readmeBytes = Buffer.from(readmeText, 'utf8');
  if (readmeBytes.byteLength > remainingRawBytes) {
    throw new DomainError(
      'SIGN_DOSSIER_TOO_LARGE',
      413,
      'Tổng dung lượng hồ sơ nén vượt quá giới hạn 150 MiB; hãy thu hẹp bộ lọc',
    );
  }
  entries.push({ name: 'README-xac-thuc.txt', data: readmeBytes, compression: 'deflate' });

  const zipResult = buildDossierZipWithManifest(entries);

  const contentDisposition = attachmentDisposition(orgSlug, options.filenameParts, 'zip');

  await deps.runtime.execute(
    'sign.dossier.export',
    {
      mode: data.mode,
      ...(options.envelopeId ? { envelopeId: options.envelopeId } : {}),
      envelopeCount: data.items.length,
      entryCount: zipResult.entries.length,
      rawBytes: zipResult.totalRawBytes,
      ...(data.filters.includeConfidential ? { includeConfidential: true } : {}),
    },
    { actor, orgId },
  );

  return new Response(deps.held(zipResult.bytes, release, c), {
    headers: {
      'content-type': 'application/zip',
      'content-disposition': contentDisposition,
      'cache-control': 'private, no-store',
      'x-content-type-options': 'nosniff',
      'content-security-policy': "default-src 'none'; sandbox",
    },
  });
}

async function authorizeDossierUser(c: Context, deps: SignDossierHttpDeps) {
  const user = c.get('user') as AuthUser;
  if (user.extension) {
    throw new DomainError('FORBIDDEN', 403, 'Mã của tiện ích Ludy không được dùng cho việc này', {
      rule: 'extension_scope',
    });
  }
  const orgSlug = readOrgSlug(c);
  const orgId = await resolveOrg(deps.runtime, user, orgSlug);
  if (!deps.runtime.installed('sign') || !(await deps.requireAppOn(orgId, 'sign'))) {
    throw new DomainError('MODULE_OFF', 404, 'Ứng dụng sign đã được tắt cho công ty này', {
      module: 'sign',
    });
  }
  return { user, orgId, orgSlug };
}

async function handleSignEnvelopeDossierZip(
  c: Context,
  deps: SignDossierHttpDeps,
): Promise<Response> {
  if (c.req.method === 'HEAD') return c.body(null, 405, { allow: 'GET' });
  try {
    const { user, orgId, orgSlug } = await authorizeDossierUser(c, deps);
    const parsedId = zId.safeParse(c.req.param('id'));
    if (!parsedId.success) {
      throw new DomainError('BAD_REQUEST', 400, 'ID hồ sơ ký không hợp lệ');
    }
    const release = deps.exportSlots.tryAcquire(user.userId);
    if (!release) {
      c.header('retry-after', String(EXPORT_BUSY_RETRY_SECONDS));
      throw new DomainError('EXPORT_BUSY', 503, 'Đang có nhiều lượt xuất; hãy thử lại sau vài giây');
    }
    try {
      const data = await deps.runtime.query<SignDossierDataResult>(
        'sign.dossier.single_data',
        { envelopeId: parsedId.data },
        { actor: actorOf(user), orgId },
      );
      const item = data.items[0];
      const certOrId = sanitizeZipSegment(
        item?.readiness?.certificateCode ?? parsedId.data.slice(0, 8),
        parsedId.data.slice(0, 8),
        32,
      ).replace(/[^A-Za-z0-9_.-]/g, '-');
      return await buildAndRespondZip(c, deps, {
        user,
        orgId,
        orgSlug,
        data,
        envelopeId: parsedId.data,
        filenameParts: [brandSlug(deps.brandName), 'ho-so-ky', certOrId, ORG_SLUG],
        release,
      });
    } catch (error) {
      release();
      throw error;
    }
  } catch (error) {
    return deps.problem(c, error);
  }
}

async function handleSignAuditDossierZip(
  c: Context,
  deps: SignDossierHttpDeps,
): Promise<Response> {
  if (c.req.method === 'HEAD') return c.body(null, 405, { allow: 'GET' });
  try {
    const { user, orgId, orgSlug } = await authorizeDossierUser(c, deps);
    const filters = parseBundleQuery(c);
    const release = deps.exportSlots.tryAcquire(user.userId);
    if (!release) {
      c.header('retry-after', String(EXPORT_BUSY_RETRY_SECONDS));
      throw new DomainError('EXPORT_BUSY', 503, 'Đang có nhiều lượt xuất; hãy thử lại sau vài giây');
    }
    try {
      const data = await deps.runtime.query<SignDossierDataResult>(
        'sign.dossier.bundle_data',
        filters,
        { actor: actorOf(user), orgId },
      );
      const periodLabel =
        filters.dateFrom && filters.dateTo
          ? `${filters.dateFrom}_${filters.dateTo}`
          : filters.dateFrom
            ? `tu-${filters.dateFrom}`
            : filters.dateTo
              ? `den-${filters.dateTo}`
              : data.generatedAt.slice(0, 10);
      return await buildAndRespondZip(c, deps, {
        user,
        orgId,
        orgSlug,
        data,
        filenameParts: [brandSlug(deps.brandName), 'ho-so-kiem-toan', periodLabel, ORG_SLUG],
        release,
      });
    } catch (error) {
      release();
      throw error;
    }
  } catch (error) {
    return deps.problem(c, error);
  }
}

async function handleSignEnvelopeKycAuditPdf(
  c: Context,
  deps: SignDossierHttpDeps,
): Promise<Response> {
  if (c.req.method === 'HEAD') return c.body(null, 405, { allow: 'GET' });
  try {
    const { user, orgId, orgSlug } = await authorizeDossierUser(c, deps);
    const parsedId = zId.safeParse(c.req.param('id'));
    if (!parsedId.success) {
      throw new DomainError('BAD_REQUEST', 400, 'ID hồ sơ ký không hợp lệ');
    }
    const localeRaw = c.req.query('locale')?.trim().toLowerCase();
    const locale: 'vi' | 'en' = localeRaw === 'en' ? 'en' : 'vi';
    const release = deps.exportSlots.tryAcquire(user.userId);
    if (!release) {
      c.header('retry-after', String(EXPORT_BUSY_RETRY_SECONDS));
      throw new DomainError('EXPORT_BUSY', 503, 'Đang có nhiều lượt xuất; hãy thử lại sau vài giây');
    }
    try {
      const actor = actorOf(user);
      const data = await deps.runtime.query<SignDossierDataResult>(
        'sign.dossier.single_data',
        { envelopeId: parsedId.data },
        { actor, orgId },
      );
      const item = data.items[0];
      if (!item) {
        throw new DomainError('SIGN_ENVELOPE_NOT_FOUND', 404, 'Envelope not found');
      }
      const imageFiles = item.files.filter(
        (f) => f.kind === 'attachment' && (f.contentType === 'image/png' || f.contentType === 'image/jpeg'),
      );
      if (imageFiles.length === 0) {
        throw new DomainError(
          'SIGN_NO_IMAGE_ATTACHMENTS',
          404,
          'Hồ sơ ký này chưa có ảnh đính kèm CCCD/ĐKKD để đóng dấu nước',
        );
      }

      let remainingRawBytes = SIGN_DOSSIER_MAX_RAW_BYTES;
      const attachments: WatermarkedKycAttachmentInput[] = [];
      for (const file of imageFiles) {
        if (file.sizeBytes > remainingRawBytes) {
          throw new DomainError(
            'SIGN_DOSSIER_TOO_LARGE',
            413,
            'Tổng dung lượng ảnh đính kèm vượt quá giới hạn xuất',
          );
        }
        let bytes: Uint8Array;
        try {
          bytes = await readVerified(
            deps.store,
            { key: file.storageKey, generation: file.generation, sha256: file.sha256 },
            remainingRawBytes,
          );
        } catch (error) {
          if (error instanceof BlobTooLargeError) {
            throw new DomainError(
              'SIGN_DOSSIER_TOO_LARGE',
              413,
              'Tổng dung lượng ảnh đính kèm vượt quá giới hạn xuất',
            );
          }
          throw error;
        }
        if (bytes.byteLength > remainingRawBytes) {
          throw new DomainError(
            'SIGN_DOSSIER_TOO_LARGE',
            413,
            'Tổng dung lượng ảnh đính kèm vượt quá giới hạn xuất',
          );
        }
        remainingRawBytes -= bytes.byteLength;
        attachments.push({
          filename: file.filename,
          contentType: file.contentType,
          sha256: file.sha256,
          fieldLabel: file.fieldLabel ?? null,
          signerName: file.signerName ?? null,
          bytes,
        });
      }

      const pdfBytes = buildWatermarkedKycAuditPdf({
        envelopeId: item.envelopeId,
        envelopeTitle: item.readiness.title,
        certificateCode: item.readiness.certificateCode,
        signingDateIso: item.readiness.completedAt ?? item.readiness.sentAt ?? data.generatedAt,
        locale,
        attachments,
      });
      if (pdfBytes.byteLength > SIGN_DOSSIER_MAX_RAW_BYTES) {
        throw new DomainError(
          'SIGN_DOSSIER_TOO_LARGE',
          413,
          'Dung lượng PDF chứng từ KYC vượt quá giới hạn xuất',
        );
      }

      const certOrId = sanitizeZipSegment(
        item.readiness.certificateCode ?? parsedId.data.slice(0, 8),
        parsedId.data.slice(0, 8),
        32,
      ).replace(/[^A-Za-z0-9_.-]/g, '-');
      const contentDisposition = attachmentDisposition(
        orgSlug,
        [brandSlug(deps.brandName), 'kyc-watermark', certOrId, ORG_SLUG],
        'pdf',
      );

      await deps.runtime.execute(
        'sign.dossier.export',
        {
          mode: 'single',
          envelopeId: parsedId.data,
          envelopeCount: 1,
          entryCount: attachments.length,
          rawBytes: pdfBytes.byteLength,
        },
        { actor, orgId },
      );

      return new Response(deps.held(pdfBytes, release, c), {
        headers: {
          'content-type': 'application/pdf',
          'content-disposition': contentDisposition,
          'cache-control': 'private, no-store',
          'x-content-type-options': 'nosniff',
          'content-security-policy': "default-src 'none'; sandbox",
        },
      });
    } catch (error) {
      release();
      throw error;
    }
  } catch (error) {
    return deps.problem(c, error);
  }
}

export function registerSignDossierRoutes(
  app: Hono<{ Variables: { user: AuthUser } }>,
  deps: SignDossierHttpDeps,
): void {
  app.get('/api/sign/envelopes/:id/dossier.zip', (c) => handleSignEnvelopeDossierZip(c, deps));
  app.get('/api/sign/envelopes/:id/kyc-audit.pdf', (c) => handleSignEnvelopeKycAuditPdf(c, deps));
  app.get('/api/sign/audit-dossier.zip', (c) => handleSignAuditDossierZip(c, deps));
}
