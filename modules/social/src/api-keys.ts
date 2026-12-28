// SPDX-License-Identifier: AGPL-3.0-only
// Scoped organization API keys for /api/v1/social/* external REST endpoints (#13453).
// Cleartext API key secrets are generated and SHA-256 hashed at the RPC edge BEFORE Runtime.execute(),
// so commands receive and persist only keyPrefix and keySha256 and need zero noIdempotency flags.
import { sql } from 'kysely';
import { z } from 'zod';
import type { MemberRole } from '@ludy/db';
import {
  countActiveOrgStorageBytes,
  reserveOrgStorageBytes,
  storageQuotaExceededError,
} from '@ludy/kernel';
import {
  SOCIAL_API_KEY_SCOPES,
  tableWrite,
  zId,
  zSocialApiKeyListInput,
  zSocialApiKeyRevokeInput,
  zSocialApiKeyScope,
  type SocialApiKeyListResult,
  type SocialApiKeyRecord,
  type SocialApiKeyScope,
} from '@ludy/kernel-contract';
import {
  DomainError,
  defineCommand,
  defineQuery,
  hasFreshMfa,
  type CommandContext,
  type QueryContext,
} from '@ludy/kernel-runtime';
import { socialManifest } from './manifest.ts';

const MANAGERS: readonly MemberRole[] = ['owner', 'admin'];

function assertHumanManager(ctx: CommandContext | QueryContext): string {
  if (ctx.actor.type !== 'user' || ctx.actor.mcp || ctx.actor.extension) {
    throw new DomainError('FORBIDDEN', 403, 'Chỉ chủ sở hữu hoặc quản trị viên mới quản lý được khóa API Social');
  }
  return ctx.actor.userId;
}

// Creating a long-lived scoped org API key requires fresh MFA when the caller holds MFA (ADR-0028 section 5).
function assertApiKeyStepUp(ctx: CommandContext, what: string): void {
  if (ctx.actor.type === 'user' && ctx.actor.aal === 'aal2' && !hasFreshMfa(ctx.actor)) {
    throw new DomainError(
      'STEP_UP_REQUIRED',
      403,
      `Cần xác thực hai yếu tố mới (MFA trong 5 phút gần nhất) để ${what}`,
    );
  }
}

const isoOrNull = (value: Date | string | null | undefined): string | null =>
  value === null || value === undefined ? null : new Date(value).toISOString();

interface RawApiKeyJson {
  id: string;
  name: string;
  keyPrefix: string;
  scopes: string[];
  allowedChannelSetIds: string[];
  createdBy: string | null;
  expiresAt: string | null;
  revokedAt: string | null;
  lastUsedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

function normalizeApiKeyRecord(raw: RawApiKeyJson): SocialApiKeyRecord {
  const validScopes = Array.isArray(raw.scopes)
    ? raw.scopes.filter((s): s is SocialApiKeyScope =>
        (SOCIAL_API_KEY_SCOPES as readonly string[]).includes(s),
      )
    : [];
  const allowedChannelSetIds = Array.isArray(raw.allowedChannelSetIds)
    ? raw.allowedChannelSetIds.filter((id): id is string => typeof id === 'string')
    : [];
  return {
    id: raw.id,
    name: raw.name,
    keyPrefix: raw.keyPrefix,
    scopes: validScopes,
    allowedChannelSetIds,
    createdBy: raw.createdBy ?? null,
    expiresAt: isoOrNull(raw.expiresAt),
    revokedAt: isoOrNull(raw.revokedAt),
    lastUsedAt: isoOrNull(raw.lastUsedAt),
    createdAt: new Date(raw.createdAt).toISOString(),
    updatedAt: new Date(raw.updatedAt).toISOString(),
  };
}

function mapApiKeySqlError(error: unknown): never {
  const message = error instanceof Error ? error.message : String(error);
  const sqlConstraint =
    typeof error === 'object' && error !== null ? (error as { constraint?: unknown }).constraint : undefined;
  if (
    message.includes('SOCIAL_API_KEY_DUPLICATE_NAME') ||
    sqlConstraint === 'api_key_org_active_name_uidx' ||
    message.includes('api_key_org_active_name_uidx')
  ) {
    throw new DomainError(
      'SOCIAL_API_KEY_DUPLICATE_NAME',
      409,
      'Đã có khóa API Social đang hoạt động trùng tên này',
    );
  }
  if (message.includes('SOCIAL_API_KEY_NOT_FOUND')) {
    throw new DomainError('SOCIAL_API_KEY_NOT_FOUND', 404, 'Không tìm thấy khóa API Social');
  }
  if (message.includes('SOCIAL_CHANNEL_SET_NOT_FOUND')) {
    throw new DomainError('CHANNEL_SET_NOT_FOUND', 404, 'Không tìm thấy nhóm kênh đã chọn');
  }
  if (message.includes('SOCIAL_API_KEY_LIMIT_REACHED')) {
    throw new DomainError('SOCIAL_API_KEY_LIMIT_REACHED', 422, 'Đã đạt tối đa 50 khóa API Social đang hoạt động');
  }
  if (message.includes('SOCIAL_API_KEY_INVALID_EXPIRY')) {
    throw new DomainError('SOCIAL_API_KEY_INVALID_EXPIRY', 422, 'Ngày hết hạn của khóa API phải ở tương lai');
  }
  if (message.includes('SOCIAL_FORBIDDEN')) {
    throw new DomainError('FORBIDDEN', 403, 'Chỉ chủ sở hữu hoặc quản trị viên mới quản lý được khóa API Social');
  }
  throw error;
}

const socialApiKeyList = defineQuery({
  name: 'social.api_key.list',
  input: zSocialApiKeyListInput,
  access: MANAGERS,
  handler: async (ctx): Promise<SocialApiKeyListResult> => {
    assertHumanManager(ctx);
    try {
      const { rows } = await sql<{ items: RawApiKeyJson[] }>`
        SELECT ludy_social.api_key_list() AS items
      `.execute(ctx.trx);
      const list = Array.isArray(rows[0]?.items) ? rows[0].items : [];
      return { items: list.map(normalizeApiKeyRecord) };
    } catch (error) {
      mapApiKeySqlError(error);
    }
  },
});

const zSocialApiKeyCreateCommandInput = z.strictObject({
  id: zId.optional(),
  name: z.string().trim().min(1).max(120),
  keyPrefix: z.string().regex(/^ludy_sk_[A-Za-z0-9_-]{8,16}$/),
  keySha256: z.string().regex(/^[0-9a-f]{64}$/),
  scopes: z.array(zSocialApiKeyScope).min(1).max(4),
  allowedChannelSetIds: z.array(zId).max(50).optional(),
  expiresAt: z.iso.datetime({ offset: true }).nullable().optional(),
});

const socialApiKeyCreate = defineCommand({
  name: 'social.api_key.create',
  input: zSocialApiKeyCreateCommandInput,
  risk: 'R2',
  sideEffect: 'internal',
  access: MANAGERS,
  writes: [
    tableWrite(socialManifest.tables, 'ludy_social', 'api_key', [
      'org_id',
      'id',
      'name',
      'key_prefix',
      'key_sha256',
      'scopes',
      'allowed_channel_set_ids',
      'created_by',
      'expires_at',
      'created_at',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input): Promise<SocialApiKeyRecord> => {
    assertHumanManager(ctx);
    assertApiKeyStepUp(ctx, 'tạo khóa API Social');
    const dedupedScopes = [...new Set(input.scopes)].sort();
    const dedupedSets =
      input.allowedChannelSetIds && input.allowedChannelSetIds.length > 0
        ? [...new Set(input.allowedChannelSetIds)].sort()
        : null;
    if (input.expiresAt !== undefined && input.expiresAt !== null) {
      const exp = new Date(input.expiresAt);
      if (Number.isNaN(exp.getTime()) || exp.getTime() <= ctx.now.getTime()) {
        throw new DomainError('SOCIAL_API_KEY_INVALID_EXPIRY', 422, 'Ngày hết hạn của khóa API phải ở tương lai');
      }
    }
    try {
      const { rows } = await sql<{ row: RawApiKeyJson }>`
        SELECT ludy_social.api_key_insert(
          ${input.id ?? null}::uuid,
          ${input.name}::text,
          ${input.keyPrefix}::text,
          ${input.keySha256}::text,
          ${dedupedScopes}::text[],
          ${dedupedSets}::uuid[],
          ${input.expiresAt ?? null}::timestamptz
        ) AS row
      `.execute(ctx.trx);
      const record = normalizeApiKeyRecord(rows[0]!.row);
      ctx.audit({
        apiKeyId: record.id,
        keyPrefix: record.keyPrefix,
        scopes: record.scopes,
        allowedChannelSetIds: record.allowedChannelSetIds,
        expiresAt: record.expiresAt,
      });
      return record;
    } catch (error) {
      mapApiKeySqlError(error);
    }
  },
});

const socialApiKeyRevoke = defineCommand({
  name: 'social.api_key.revoke',
  input: zSocialApiKeyRevokeInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  target: (input) => ({ type: 'social.api_key', id: input.apiKeyId }),
  writes: [
    tableWrite(socialManifest.tables, 'ludy_social', 'api_key', [
      'revoked_at',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input): Promise<SocialApiKeyRecord> => {
    assertHumanManager(ctx);
    try {
      const { rows } = await sql<{ row: RawApiKeyJson }>`
        SELECT ludy_social.api_key_revoke(${input.apiKeyId}::uuid) AS row
      `.execute(ctx.trx);
      const record = normalizeApiKeyRecord(rows[0]!.row);
      ctx.audit({
        apiKeyId: record.id,
        keyPrefix: record.keyPrefix,
        revokedAt: record.revokedAt,
      });
      return record;
    } catch (error) {
      mapApiKeySqlError(error);
    }
  },
});

const socialApiKeyStorageAdmit = defineCommand({
  name: 'social.api_key.storage_admit',
  input: z.strictObject({
    sizeBytes: z.number().int().min(1),
    sha256: z.string().regex(/^[0-9a-f]{64}$/).optional(),
    hardBytes: z.number().int().min(0).nullable(),
    softBytes: z.number().int().min(0).nullable(),
  }),
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  handler: async (ctx, input): Promise<{ reserved: boolean }> => {
    await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`ludy.upload_limit:${ctx.orgId}`}, 0))`.execute(ctx.trx);
    if (input.sha256 !== undefined) {
      const stored = await ctx.trx
        .selectFrom('ludy_kernel.file')
        .select('id')
        .where('org_id', '=', ctx.orgId)
        .where('sha256', '=', input.sha256)
        .where('original_deleted_at', 'is', null)
        .limit(1)
        .executeTakeFirst();
      if (stored) return { reserved: false };
    }
    const currentStorageBytes = await countActiveOrgStorageBytes(ctx.trx, ctx.orgId, ctx.now);
    const projectedStorageBytes = currentStorageBytes + BigInt(input.sizeBytes);
    if (input.hardBytes !== null && (currentStorageBytes >= BigInt(input.hardBytes) || projectedStorageBytes > BigInt(input.hardBytes))) {
      throw storageQuotaExceededError(input.hardBytes, Number(currentStorageBytes), input.sizeBytes);
    }
    await reserveOrgStorageBytes(ctx.trx, ctx.orgId, input.sizeBytes, input.sha256, ctx.now);
    return { reserved: true };
  },
});

export const socialApiKeyQueries = [socialApiKeyList] as const;
export const socialApiKeyCommands = [socialApiKeyCreate, socialApiKeyRevoke, socialApiKeyStorageAdmit] as const;
