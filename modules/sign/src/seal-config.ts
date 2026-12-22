// SPDX-License-Identifier: AGPL-3.0-only
// Opt-in BYO PDF Document Sealing certificate config commands and queries (Wave 37D Slice 106, #11286).
// - Strictly disabled by default (mode = 'self_signed', enabled = false) for $0 self-signed parity.
// - Owner/admin + fresh MFA step-up required when enabling BYO sealing or changing credentials/endpoints.
// - Encrypted PKCS#12 / CSC Cloud HSM secrets are sealed at the kernel edge via CredentialBroker and never returned in API responses.
import { sql } from 'kysely';
import { z } from 'zod';
import {
  SIGN_SEAL_MODES,
  tableWrite,
  type SignSealConfigView,
  type SignSealExpiryStatus,
  type SignSealMode,
} from '@ludy/kernel-contract';
import {
  DomainError,
  defineCommand,
  defineQuery,
  hasFreshMfa,
  type CommandContext,
  type QueryContext,
  type UserActor,
} from '@ludy/kernel-runtime';
import { signManifest } from './manifest.ts';
import type { SignCommandList, SignQueryList } from './shared.ts';

export const SIGN_SEAL_EXPIRY_WARNING_DAYS = 30;
const MS_PER_DAY = 86_400_000;

export interface SignSealConfigSystemRecord {
  id: string;
  mode: SignSealMode;
  enabled: boolean;
  label: string | null;
  cscBaseUrl: string | null;
  cscCredentialId: string | null;
  credentialKeyId: string | null;
  credentialEnvelopeBase64: string | null;
  certSubject: string | null;
  certIssuer: string | null;
  certSerial: string | null;
  certValidFrom: string | null;
  certValidUntil: string | null;
}

export function classifySealCertExpiry(
  validUntil: Date | string | null | undefined,
  now: Date = new Date(),
): { daysUntilExpiry: number | null; expiryStatus: SignSealExpiryStatus } {
  if (!validUntil) {
    return { daysUntilExpiry: null, expiryStatus: 'none' };
  }
  const expiresAt = validUntil instanceof Date ? validUntil : new Date(validUntil);
  if (Number.isNaN(expiresAt.getTime())) {
    return { daysUntilExpiry: null, expiryStatus: 'none' };
  }
  const diffMs = expiresAt.getTime() - now.getTime();
  if (diffMs <= 0) {
    return { daysUntilExpiry: 0, expiryStatus: 'expired' };
  }
  const days = Math.ceil(diffMs / MS_PER_DAY);
  if (days <= SIGN_SEAL_EXPIRY_WARNING_DAYS) {
    return { daysUntilExpiry: days, expiryStatus: 'expiring_soon' };
  }
  return { daysUntilExpiry: days, expiryStatus: 'valid' };
}

export function buildDeterministicSealExplanation(
  view: SignSealConfigView,
  language: 'vi' | 'en' = 'vi',
): {
  summary: string;
  adobeTrustStatus: string;
  renewalSteps: string[];
} {
  if (language === 'en') {
    if (!view.enabled || view.mode === 'self_signed') {
      return {
        summary:
          'Your workspace currently uses Ludy built-in self-signed PDF sealing ($0 default). Documents remain tamper-evident with Ludy certificate.json and verification links.',
        adobeTrustStatus:
          'Adobe Acrobat shows an unknown-issuer notice for self-signed seals until you configure a BYO AATL PKCS#12 or CSC Cloud HSM certificate.',
        renewalSteps: [
          'Keep self-signed sealing at $0 if internal tamper-evidence is sufficient.',
          'To show the Adobe AATL green tick, obtain a document signing certificate (PKCS#12 .p12/.pfx or CSC Cloud HSM such as SSL.com eSigner / Certum).',
          'Upload or connect your certificate in eSign Settings with owner/admin MFA step-up.',
        ],
      };
    }
    const modeLabel = view.mode === 'pkcs12' ? 'PKCS#12 (.p12/.pfx)' : 'CSC Cloud HSM API';
    const expiryNote =
      view.expiryStatus === 'expired'
        ? 'Your configured sealing certificate has expired. New envelopes will fall back or fail until renewed.'
        : view.expiryStatus === 'expiring_soon' && view.daysUntilExpiry !== null
          ? `Your configured sealing certificate expires in ${view.daysUntilExpiry} day(s). Renew it before expiry to avoid interruption.`
          : 'Your configured BYO sealing certificate is active and valid.';
    return {
      summary: `BYO PDF sealing is active using ${modeLabel}${view.label ? ` (${view.label})` : ''}. ${expiryNote}`,
      adobeTrustStatus:
        'If issued by an Adobe Approved Trust List (AATL) CA, Adobe Acrobat displays the trusted green signature banner automatically.',
      renewalSteps: [
        'Request certificate renewal from your CA or Cloud HSM provider at least 15-30 days before expiry.',
        'Download the renewed PKCS#12 bundle or update the CSC Cloud HSM credential ID and API secret.',
        'Save the updated certificate in eSign Settings (requires owner/admin MFA step-up) and verify the new expiry date.',
      ],
    };
  }

  if (!view.enabled || view.mode === 'self_signed') {
    return {
      summary:
        'Doanh nghiệp đang dùng niêm phong PDF tự ký mặc định của Ludy (chi phí 0đ). Tài liệu vẫn giữ nguyên bằng chứng chống sửa đổi kèm tệp certificate.json và mã QR xác thực.',
      adobeTrustStatus:
        'Adobe Acrobat sẽ báo chữ ký từ đơn vị tự phát hành (chưa có dấu tích xanh AATL) cho tới khi bạn bật chứng thư BYO AATL (PKCS#12 hoặc CSC Cloud HSM).',
      renewalSteps: [
        'Giữ nguyên chế độ tự ký 0đ nếu nhu cầu hiện tại chỉ cần chống sửa đổi và tra cứu trên Ludy.',
        'Nếu đối tác yêu cầu dấu tích xanh Adobe AATL, đăng ký chứng thư Document Signing (tệp .p12/.pfx hoặc CSC Cloud HSM như SSL.com eSigner / Certum).',
        'Vào Cài đặt eSign -> Chứng thư niêm phong PDF, tải chứng thư hoặc nhập thông tin CSC và xác nhận MFA.',
      ],
    };
  }

  const modeLabel = view.mode === 'pkcs12' ? 'PKCS#12 (.p12/.pfx)' : 'CSC Cloud HSM API';
  const expiryNote =
    view.expiryStatus === 'expired'
      ? 'Chứng thư niêm phong đã hết hạn. Vui lòng gia hạn và cập nhật ngay để không gián đoạn việc niêm phong PDF.'
      : view.expiryStatus === 'expiring_soon' && view.daysUntilExpiry !== null
        ? `Chứng thư niêm phong sẽ hết hạn sau ${view.daysUntilExpiry} ngày. Nên gia hạn sớm để tránh gián đoạn.`
        : 'Chứng thư niêm phong BYO đang hoạt động và còn hiệu lực.';

  return {
    summary: `Đang bật niêm phong PDF bằng chứng thư riêng (${modeLabel}${view.label ? ` - ${view.label}` : ''}). ${expiryNote}`,
    adobeTrustStatus:
      'Nếu chứng thư thuộc danh sách Adobe Approved Trust List (AATL), Adobe Acrobat sẽ tự động hiển thị dấu tích xanh tin cậy khi mở tệp PDF đã ký.',
    renewalSteps: [
      'Liên hệ nhà cung cấp chứng thư (CA hoặc Cloud HSM) để gia hạn trước ngày hết hạn tối thiểu 15 đến 30 ngày.',
      'Chuẩn bị tệp PKCS#12 mới kèm mật khẩu (hoặc cập nhật Credential ID / mã bí mật API CSC mới).',
      'Cập nhật lại trong Cài đặt eSign (cần quyền chủ sở hữu/quản trị viên và xác thực MFA) rồi kiểm tra ngày hết hạn mới.',
    ],
  };
}

function assertHumanUser(
  ctx: Pick<CommandContext, 'actor'>,
): asserts ctx is { actor: Extract<CommandContext['actor'], { type: 'user' }> } {
  if (ctx.actor.type !== 'user') {
    throw new DomainError('FORBIDDEN', 403, 'Chỉ thành viên con người mới thao tác được cấu hình chứng thư niêm phong PDF');
  }
}

function assertSystem(ctx: Pick<QueryContext, 'actor'>): void {
  if (ctx.actor.type !== 'system') {
    throw new DomainError('FORBIDDEN', 403, 'Only system workers can read sealed seal configuration');
  }
}

async function assertHumanOwnerOrAdmin(
  ctx: Pick<QueryContext, 'actor' | 'trx' | 'orgId'>,
): Promise<{ userId: string; actor: UserActor }> {
  assertHumanUser(ctx);
  const member = await ctx.trx
    .selectFrom('ludy_kernel.tenant_member')
    .select(['role'])
    .where('org_id', '=', ctx.orgId)
    .where('user_id', '=', ctx.actor.userId)
    .executeTakeFirst();
  if (!member || (member.role !== 'owner' && member.role !== 'admin')) {
    throw new DomainError('FORBIDDEN', 403, 'Chỉ chủ sở hữu hoặc quản trị viên mới thay đổi được chứng thư niêm phong PDF');
  }
  return { userId: ctx.actor.userId, actor: ctx.actor };
}

function toSealMode(raw: string | null | undefined): SignSealMode {
  if (raw === 'pkcs12' || raw === 'csc') return raw;
  return 'self_signed';
}

async function readSealConfigView(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
  now: Date,
  canViewAdminMetadata: boolean,
): Promise<SignSealConfigView> {
  const row = await ctx.trx
    .selectFrom('ludy_sign.org_seal_config')
    .select([
      'mode',
      'enabled',
      'label',
      'csc_base_url',
      'csc_credential_id',
      'credential_key_id',
      'credential_hint',
      'cert_subject',
      'cert_issuer',
      'cert_serial',
      'cert_valid_from',
      'cert_valid_until',
      'updated_at',
    ])
    .where('org_id', '=', ctx.orgId)
    .executeTakeFirst();

  const certValidFrom = row?.cert_valid_from ? new Date(row.cert_valid_from).toISOString() : null;
  const certValidUntil = row?.cert_valid_until ? new Date(row.cert_valid_until).toISOString() : null;
  const { daysUntilExpiry, expiryStatus } = classifySealCertExpiry(certValidUntil, now);

  return {
    configured: Boolean(row),
    mode: toSealMode(row?.mode),
    enabled: row?.enabled ?? false,
    label: row?.label ?? null,
    cscBaseUrl: canViewAdminMetadata ? (row?.csc_base_url ?? null) : null,
    cscCredentialId: canViewAdminMetadata ? (row?.csc_credential_id ?? null) : null,
    credentialConfigured: Boolean(row?.credential_key_id),
    credentialHint: canViewAdminMetadata ? (row?.credential_hint ?? null) : null,
    certSubject: row?.cert_subject ?? null,
    certIssuer: row?.cert_issuer ?? null,
    certSerial: row?.cert_serial ?? null,
    certValidFrom,
    certValidUntil,
    daysUntilExpiry,
    expiryStatus,
    updatedAt: row?.updated_at ? new Date(row.updated_at).toISOString() : null,
  };
}

const signSealConfigGet = defineQuery({
  name: 'sign.seal_config.get',
  input: z.strictObject({}),
  access: ['owner', 'admin', 'member', 'viewer'],
  handler: async (ctx): Promise<SignSealConfigView> => {
    assertHumanUser(ctx);
    const member = await ctx.trx
      .selectFrom('ludy_kernel.tenant_member')
      .select(['role'])
      .where('org_id', '=', ctx.orgId)
      .where('user_id', '=', ctx.actor.userId)
      .executeTakeFirst();
    const isAdmin = member?.role === 'owner' || member?.role === 'admin';
    return readSealConfigView(ctx, new Date(), isAdmin);
  },
});

async function readSealedSealConfigRow(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
): Promise<SignSealConfigSystemRecord | null> {
  const row = await ctx.trx
    .selectFrom('ludy_sign.org_seal_config')
    .select([
      'id',
      'mode',
      'enabled',
      'label',
      'csc_base_url',
      'csc_credential_id',
      'credential_key_id',
      'credential_ciphertext',
      'cert_subject',
      'cert_issuer',
      'cert_serial',
      'cert_valid_from',
      'cert_valid_until',
    ])
    .where('org_id', '=', ctx.orgId)
    .executeTakeFirst();
  if (!row) return null;
  return {
    id: row.id,
    mode: toSealMode(row.mode),
    enabled: row.enabled,
    label: row.label ?? null,
    cscBaseUrl: row.csc_base_url ?? null,
    cscCredentialId: row.csc_credential_id ?? null,
    credentialKeyId: row.credential_key_id ?? null,
    credentialEnvelopeBase64: row.credential_ciphertext ? Buffer.from(row.credential_ciphertext).toString('base64') : null,
    certSubject: row.cert_subject ?? null,
    certIssuer: row.cert_issuer ?? null,
    certSerial: row.cert_serial ?? null,
    certValidFrom: row.cert_valid_from ? new Date(row.cert_valid_from).toISOString() : null,
    certValidUntil: row.cert_valid_until ? new Date(row.cert_valid_until).toISOString() : null,
  };
}

const signSealConfigSystemGet = defineQuery({
  name: 'sign.seal_config.system_get',
  input: z.strictObject({}),
  access: 'system',
  handler: async (ctx): Promise<SignSealConfigSystemRecord | null> => {
    assertSystem(ctx);
    return readSealedSealConfigRow(ctx);
  },
});

const signSealConfigAdminSealedGet = defineQuery({
  name: 'sign.seal_config.admin_sealed_get',
  input: z.strictObject({}),
  access: ['owner', 'admin'],
  handler: async (ctx): Promise<SignSealConfigSystemRecord | null> => {
    await assertHumanOwnerOrAdmin(ctx);
    return readSealedSealConfigRow(ctx);
  },
});

const SIGN_SEAL_CONFIG_WRITE = tableWrite(signManifest.tables, 'ludy_sign', 'org_seal_config', [
  'org_id',
  'mode',
  'enabled',
  'label',
  'csc_base_url',
  'csc_credential_id',
  'credential_key_id',
  'credential_ciphertext',
  'credential_hint',
  'cert_subject',
  'cert_issuer',
  'cert_serial',
  'cert_valid_from',
  'cert_valid_until',
  'updated_by',
  'created_at',
  'updated_at',
]);

const zSignSealConfigUpsertCommandInput = z.strictObject({
  mode: z.enum(SIGN_SEAL_MODES),
  enabled: z.boolean(),
  label: z.string().trim().min(1).max(120).nullable().optional(),
  cscBaseUrl: z.string().trim().min(8).max(2048).nullable().optional(),
  cscCredentialId: z.string().trim().min(1).max(256).nullable().optional(),
  credentialKeyId: z.string().min(1).max(128).optional(),
  credentialEnvelopeBase64: z.string().min(1).max(300_000).optional(),
  credentialHint: z.string().min(1).max(64).optional(),
  credentialSecretRotated: z.boolean().optional(),
  certSubject: z.string().max(512).nullable().optional(),
  certIssuer: z.string().max(512).nullable().optional(),
  certSerial: z.string().max(128).nullable().optional(),
  certValidFrom: z.string().datetime().nullable().optional(),
  certValidUntil: z.string().datetime().nullable().optional(),
  clearCredential: z.boolean().optional(),
});

const signSealConfigUpsert = defineCommand({
  name: 'sign.seal_config.upsert',
  input: zSignSealConfigUpsertCommandInput,
  risk: 'R2',
  sideEffect: 'external',
  access: ['owner', 'admin'],
  writes: [SIGN_SEAL_CONFIG_WRITE],
  handler: async (ctx, input): Promise<SignSealConfigView> => {
    const { userId, actor: userActor } = await assertHumanOwnerOrAdmin(ctx);

    await sql`
      SELECT pg_catalog.pg_advisory_xact_lock(
        pg_catalog.hashtextextended(${`ludy_sign.org_seal_config:${ctx.orgId}`}, 0)
      )
    `.execute(ctx.trx);

    const existing = await ctx.trx
      .selectFrom('ludy_sign.org_seal_config')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .executeTakeFirst();

    const now = new Date();
    const hasNewSecret = Boolean(input.credentialKeyId && input.credentialEnvelopeBase64);

    const nextMode: SignSealMode = input.mode;
    const nextEnabled = nextMode === 'self_signed' ? false : input.enabled;
    const nextLabel = input.label !== undefined ? input.label : (existing?.label ?? null);
    const nextCscBaseUrl =
      nextMode === 'csc'
        ? (input.cscBaseUrl !== undefined ? input.cscBaseUrl : (existing?.csc_base_url ?? null))
        : null;
    const nextCscCredentialId =
      nextMode === 'csc'
        ? (input.cscCredentialId !== undefined ? input.cscCredentialId : (existing?.csc_credential_id ?? null))
        : null;

    if (nextCscBaseUrl !== null && !nextCscBaseUrl.startsWith('https://')) {
      throw new DomainError('SIGN_SEAL_CSC_HTTPS_REQUIRED', 422, 'URL dịch vụ CSC Cloud HSM bắt buộc dùng HTTPS');
    }

    const secretRotated = hasNewSecret && (input.credentialSecretRotated ?? true);
    if (
      nextMode === 'csc' &&
      existing?.credential_key_id &&
      nextCscBaseUrl !== (existing.csc_base_url ?? null) &&
      !secretRotated &&
      !input.clearCredential
    ) {
      throw new DomainError(
        'SIGN_SEAL_CSC_SECRET_REQUIRED_ON_URL_CHANGE',
        422,
        'Khi thay đổi URL CSC Cloud HSM, bắt buộc nhập lại mã bí mật API mới hoặc xóa khóa hiện tại',
      );
    }

    const modeChanged = existing ? existing.mode !== nextMode : nextMode !== 'self_signed';
    const nextKeyId = input.clearCredential || nextMode === 'self_signed'
      ? null
      : hasNewSecret
        ? (input.credentialKeyId ?? null)
        : modeChanged
          ? null
          : (existing?.credential_key_id ?? null);
    const nextCiphertext = input.clearCredential || nextMode === 'self_signed'
      ? null
      : hasNewSecret
        ? Buffer.from(input.credentialEnvelopeBase64!, 'base64')
        : modeChanged
          ? null
          : (existing?.credential_ciphertext ?? null);
    const nextHint = input.clearCredential || nextMode === 'self_signed'
      ? null
      : hasNewSecret
        ? (input.credentialHint ?? null)
        : modeChanged
          ? null
          : (existing?.credential_hint ?? null);

    const nextCertSubject = input.clearCredential || nextMode === 'self_signed'
      ? null
      : input.certSubject !== undefined
        ? input.certSubject
        : modeChanged
          ? null
          : (existing?.cert_subject ?? null);
    const nextCertIssuer = input.clearCredential || nextMode === 'self_signed'
      ? null
      : input.certIssuer !== undefined
        ? input.certIssuer
        : modeChanged
          ? null
          : (existing?.cert_issuer ?? null);
    const nextCertSerial = input.clearCredential || nextMode === 'self_signed'
      ? null
      : input.certSerial !== undefined
        ? input.certSerial
        : modeChanged
          ? null
          : (existing?.cert_serial ?? null);
    const nextCertValidFrom = input.clearCredential || nextMode === 'self_signed'
      ? null
      : input.certValidFrom !== undefined
        ? input.certValidFrom
        : modeChanged
          ? null
          : (existing?.cert_valid_from ? new Date(existing.cert_valid_from).toISOString() : null);
    const nextCertValidUntil = input.clearCredential || nextMode === 'self_signed'
      ? null
      : input.certValidUntil !== undefined
        ? input.certValidUntil
        : modeChanged
          ? null
          : (existing?.cert_valid_until ? new Date(existing.cert_valid_until).toISOString() : null);

    if (nextCertValidUntil && (nextEnabled || input.certValidUntil !== undefined)) {
      const expiresAt = new Date(nextCertValidUntil);
      if (Number.isNaN(expiresAt.getTime()) || expiresAt.getTime() <= now.getTime()) {
        throw new DomainError(
          'SIGN_SEAL_CERT_EXPIRED',
          422,
          'Chứng thư niêm phong PDF đã hết hạn và không thể lưu. Vui lòng dùng chứng thư còn hiệu lực.',
        );
      }
    }

    if (nextEnabled) {
      if (!nextKeyId || !nextCiphertext) {
        throw new DomainError(
          'SIGN_SEAL_CREDENTIAL_REQUIRED',
          422,
          'Cần tải lên chứng thư PKCS#12 hoặc mã bí mật CSC Cloud HSM trước khi bật niêm phong BYO',
        );
      }
      if (nextMode === 'csc' && (!nextCscBaseUrl || !nextCscCredentialId || !nextCertValidUntil)) {
        throw new DomainError(
          'SIGN_SEAL_CSC_CONFIG_REQUIRED',
          422,
          'Cần nhập đầy đủ URL HTTPS, Credential ID và chuỗi chứng thư X.509 PEM cho CSC Cloud HSM trước khi bật',
        );
      }
    }

    const requiresStepUp =
      nextEnabled ||
      Boolean(existing && existing.enabled !== nextEnabled) ||
      hasNewSecret ||
      Boolean(input.clearCredential) ||
      nextCscBaseUrl !== (existing?.csc_base_url ?? null) ||
      nextCscCredentialId !== (existing?.csc_credential_id ?? null) ||
      modeChanged;

    if (requiresStepUp && !hasFreshMfa(userActor)) {
      throw new DomainError(
        'STEP_UP_REQUIRED',
        403,
        'Cần xác thực lại MFA để thay đổi cấu hình chứng thư niêm phong PDF',
      );
    }

    if (existing) {
      await ctx.trx
        .updateTable('ludy_sign.org_seal_config')
        .set({
          mode: nextMode,
          enabled: nextEnabled,
          label: nextLabel,
          csc_base_url: nextCscBaseUrl,
          csc_credential_id: nextCscCredentialId,
          credential_key_id: nextKeyId,
          credential_ciphertext: nextCiphertext,
          credential_hint: nextHint,
          cert_subject: nextCertSubject,
          cert_issuer: nextCertIssuer,
          cert_serial: nextCertSerial,
          cert_valid_from: nextCertValidFrom,
          cert_valid_until: nextCertValidUntil,
          updated_by: userId,
          updated_at: now,
        })
        .where('org_id', '=', ctx.orgId)
        .execute();
    } else {
      await ctx.trx
        .insertInto('ludy_sign.org_seal_config')
        .values({
          org_id: ctx.orgId,
          mode: nextMode,
          enabled: nextEnabled,
          label: nextLabel,
          csc_base_url: nextCscBaseUrl,
          csc_credential_id: nextCscCredentialId,
          credential_key_id: nextKeyId,
          credential_ciphertext: nextCiphertext,
          credential_hint: nextHint,
          cert_subject: nextCertSubject,
          cert_issuer: nextCertIssuer,
          cert_serial: nextCertSerial,
          cert_valid_from: nextCertValidFrom,
          cert_valid_until: nextCertValidUntil,
          updated_by: userId,
          created_at: now,
          updated_at: now,
        })
        .execute();
    }

    ctx.audit({
      mode: nextMode,
      enabled: nextEnabled,
      credentialUpdated: hasNewSecret,
      credentialCleared: Boolean(input.clearCredential),
      certSerial: nextCertSerial,
      certValidUntil: nextCertValidUntil,
    });

    return readSealConfigView(ctx, now, true);
  },
});

const signSealConfigDisable = defineCommand({
  name: 'sign.seal_config.disable',
  input: z.strictObject({
    clearCredential: z.boolean().optional(),
  }),
  risk: 'R2',
  sideEffect: 'internal',
  access: ['owner', 'admin'],
  writes: [SIGN_SEAL_CONFIG_WRITE],
  handler: async (ctx, input): Promise<SignSealConfigView> => {
    const { userId, actor: userActor } = await assertHumanOwnerOrAdmin(ctx);

    if (!hasFreshMfa(userActor)) {
      throw new DomainError(
        'STEP_UP_REQUIRED',
        403,
        'Cần xác thực lại MFA để tắt hoặc xóa cấu hình chứng thư niêm phong PDF',
      );
    }

    await sql`
      SELECT pg_catalog.pg_advisory_xact_lock(
        pg_catalog.hashtextextended(${`ludy_sign.org_seal_config:${ctx.orgId}`}, 0)
      )
    `.execute(ctx.trx);

    const existing = await ctx.trx
      .selectFrom('ludy_sign.org_seal_config')
      .select(['id'])
      .where('org_id', '=', ctx.orgId)
      .executeTakeFirst();

    const now = new Date();
    if (existing) {
      await ctx.trx
        .updateTable('ludy_sign.org_seal_config')
        .set({
          enabled: false,
          ...(input.clearCredential
            ? {
                mode: 'self_signed',
                csc_base_url: null,
                csc_credential_id: null,
                credential_key_id: null,
                credential_ciphertext: null,
                credential_hint: null,
                cert_subject: null,
                cert_issuer: null,
                cert_serial: null,
                cert_valid_from: null,
                cert_valid_until: null,
              }
            : {}),
          updated_by: userId,
          updated_at: now,
        })
        .where('org_id', '=', ctx.orgId)
        .execute();
    }

    ctx.audit({
      mode: 'self_signed',
      enabled: false,
      credentialCleared: Boolean(input.clearCredential),
    });

    return readSealConfigView(ctx, now, true);
  },
});

export const signSealConfigCommands: SignCommandList = [
  signSealConfigUpsert,
  signSealConfigDisable,
];

export const signSealConfigQueries: SignQueryList = [
  signSealConfigGet,
  signSealConfigSystemGet,
  signSealConfigAdminSealedGet,
];
