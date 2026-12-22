// SPDX-License-Identifier: AGPL-3.0-only
// Unified organization REST API keys (ludy_kernel.api_key, #10368).
// Cleartext secrets (ludy_ak_*) are generated and SHA-256 hashed at the RPC edge BEFORE Runtime.execute(),
// so commands persist only keyPrefix and keySha256 and never store or log raw secrets.
import { sql } from 'kysely';
import { z } from 'zod';
import type { MemberRole } from '@ludy/db';
import {
  ORG_API_KEY_SCOPES,
  columns,
  tableWrite,
  zId,
  zOrgApiKeyGraceWindow,
  zOrgApiKeyListInput,
  zOrgApiKeyRevokeInput,
  zOrgApiKeyScope,
  type OrgApiKeyListResult,
  type OrgApiKeyRecord,
  type OrgApiKeyScope,
} from '@ludy/kernel-contract';
import {
  DomainError,
  defineCommand,
  defineQuery,
  hasFreshMfa,
  type CommandContext,
  type CommandDef,
  type QueryContext,
  type QueryDef,
} from '@ludy/kernel-runtime';

const API_KEY_TABLES = {
  ludy_kernel: {
    api_key: columns(
      ['org_id', 'id', 'name', 'key_prefix', 'scopes', 'created_by', 'expires_at', 'revoked_at', 'last_used_at', 'request_count', 'rotated_from_id', 'created_at', 'updated_at'],
      { key_sha256: 'sensitive' },
    ),
  },
} as const;

const MANAGERS: readonly MemberRole[] = ['owner', 'admin'];

function assertHumanManager(ctx: CommandContext | QueryContext): string {
  if (ctx.actor.type !== 'user' || ctx.actor.mcp || ctx.actor.extension) {
    throw new DomainError('FORBIDDEN', 403, 'Only human workspace owners and admins can manage API keys');
  }
  return ctx.actor.userId;
}

// Creating a long-lived scoped org API key requires a fresh second factor when the caller holds MFA (ADR-0028 section 5).
function assertApiKeyStepUp(ctx: CommandContext, what: string): void {
  if (ctx.actor.type === 'user' && ctx.actor.aal === 'aal2' && !hasFreshMfa(ctx.actor)) {
    throw new DomainError(
      'STEP_UP_REQUIRED',
      403,
      `Fresh two-factor authentication (MFA within 5 minutes) is required to ${what}`,
    );
  }
}

const isoOrNull = (value: Date | string | null | undefined): string | null =>
  value === null || value === undefined ? null : new Date(value).toISOString();

interface RawOrgApiKeyJson {
  id: string;
  name: string;
  keyPrefix: string;
  scopes: string[];
  createdBy: string | null;
  expiresAt: string | null;
  revokedAt: string | null;
  lastUsedAt: string | null;
  requestCount: number | string;
  rotatedFromId: string | null;
  createdAt: string;
  updatedAt: string;
}

function normalizeOrgApiKeyRecord(raw: RawOrgApiKeyJson): OrgApiKeyRecord {
  const validScopes = Array.isArray(raw.scopes)
    ? raw.scopes.filter((s): s is OrgApiKeyScope =>
        (ORG_API_KEY_SCOPES as readonly string[]).includes(s),
      )
    : [];
  const rawCount = typeof raw.requestCount === 'string' ? Number(raw.requestCount) : raw.requestCount;
  const requestCount = Number.isFinite(rawCount) && rawCount >= 0 ? Math.trunc(rawCount) : 0;
  return {
    id: raw.id,
    name: raw.name,
    keyPrefix: raw.keyPrefix,
    scopes: validScopes,
    createdBy: raw.createdBy ?? null,
    expiresAt: isoOrNull(raw.expiresAt),
    revokedAt: isoOrNull(raw.revokedAt),
    lastUsedAt: isoOrNull(raw.lastUsedAt),
    requestCount,
    rotatedFromId: raw.rotatedFromId ?? null,
    createdAt: new Date(raw.createdAt).toISOString(),
    updatedAt: new Date(raw.updatedAt).toISOString(),
  };
}

function mapOrgApiKeySqlError(error: unknown): never {
  const message = error instanceof Error ? error.message : String(error);
  const sqlConstraint =
    typeof error === 'object' && error !== null ? (error as { constraint?: unknown }).constraint : undefined;
  if (
    message.includes('API_KEY_DUPLICATE_NAME') ||
    sqlConstraint === 'api_key_org_active_name_uidx' ||
    message.includes('api_key_org_active_name_uidx')
  ) {
    throw new DomainError(
      'API_KEY_DUPLICATE_NAME',
      409,
      'An active API key with that name already exists',
    );
  }
  if (message.includes('API_KEY_NOT_FOUND')) {
    throw new DomainError('API_KEY_NOT_FOUND', 404, 'API key not found');
  }
  if (message.includes('API_KEY_ALREADY_REVOKED')) {
    throw new DomainError('API_KEY_ALREADY_REVOKED', 409, 'Revoked API keys cannot be rotated');
  }
  if (message.includes('API_KEY_ALREADY_ROTATED')) {
    throw new DomainError('API_KEY_ALREADY_ROTATED', 409, 'This API key has already been rotated');
  }
  if (message.includes('API_KEY_EXPIRED')) {
    throw new DomainError('API_KEY_EXPIRED', 409, 'Expired API keys cannot be rotated');
  }
  if (message.includes('API_KEY_INVALID_GRACE_WINDOW')) {
    throw new DomainError('API_KEY_INVALID_GRACE_WINDOW', 422, 'Grace window must be immediate, 24h, or 72h');
  }
  if (message.includes('API_KEY_LIMIT_REACHED')) {
    throw new DomainError('API_KEY_LIMIT_REACHED', 422, 'Maximum active API keys (50) reached for this workspace');
  }
  if (message.includes('API_KEY_INVALID_EXPIRY')) {
    throw new DomainError('API_KEY_INVALID_EXPIRY', 422, 'API key expiry must be in the future');
  }
  if (message.includes('API_KEY_INVALID_NAME')) {
    throw new DomainError('API_KEY_INVALID_NAME', 422, 'API key name must be 1 to 120 characters');
  }
  if (message.includes('API_KEY_INVALID_SCOPES')) {
    throw new DomainError('API_KEY_INVALID_SCOPES', 422, 'At least one valid API key scope is required');
  }
  if (message.includes('API_KEY_FORBIDDEN')) {
    throw new DomainError('FORBIDDEN', 403, 'Only workspace owners and admins can manage API keys');
  }
  throw error;
}

const orgApiKeyList = defineQuery({
  name: 'kernel.api_key.list',
  input: zOrgApiKeyListInput,
  access: MANAGERS,
  handler: async (ctx): Promise<OrgApiKeyListResult> => {
    assertHumanManager(ctx);
    try {
      const { rows } = await sql<{ items: RawOrgApiKeyJson[] }>`
        SELECT ludy_kernel.api_key_list() AS items
      `.execute(ctx.trx);
      const list = Array.isArray(rows[0]?.items) ? rows[0].items : [];
      return { items: list.map(normalizeOrgApiKeyRecord) };
    } catch (error) {
      mapOrgApiKeySqlError(error);
    }
  },
});

const zOrgApiKeyCreateCommandInput = z.strictObject({
  id: zId.optional(),
  name: z.string().trim().min(1).max(120),
  keyPrefix: z.string().regex(/^ludy_ak_[A-Za-z0-9_-]{8,16}$/),
  keySha256: z.string().regex(/^[0-9a-f]{64}$/),
  scopes: z.array(zOrgApiKeyScope).min(1).max(ORG_API_KEY_SCOPES.length),
  expiresAt: z.iso.datetime({ offset: true }).nullable().optional(),
});

const orgApiKeyCreate = defineCommand({
  name: 'kernel.api_key.create',
  input: zOrgApiKeyCreateCommandInput,
  risk: 'R2',
  sideEffect: 'internal',
  access: MANAGERS,
  writes: [
    tableWrite(API_KEY_TABLES, 'ludy_kernel', 'api_key', [
      'org_id',
      'id',
      'name',
      'key_prefix',
      'key_sha256',
      'scopes',
      'created_by',
      'expires_at',
      'created_at',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input): Promise<OrgApiKeyRecord> => {
    assertHumanManager(ctx);
    assertApiKeyStepUp(ctx, 'create workspace API keys');
    const dedupedScopes = [...new Set(input.scopes)].sort();
    if (input.expiresAt !== undefined && input.expiresAt !== null) {
      const exp = new Date(input.expiresAt);
      if (Number.isNaN(exp.getTime()) || exp.getTime() <= ctx.now.getTime()) {
        throw new DomainError('API_KEY_INVALID_EXPIRY', 422, 'API key expiry must be in the future');
      }
    }
    try {
      const { rows } = await sql<{ row: RawOrgApiKeyJson }>`
        SELECT ludy_kernel.api_key_insert(
          ${input.id ?? null}::uuid,
          ${input.name}::text,
          ${input.keyPrefix}::text,
          ${input.keySha256}::text,
          ${dedupedScopes}::text[],
          ${input.expiresAt ?? null}::timestamptz
        ) AS row
      `.execute(ctx.trx);
      const record = normalizeOrgApiKeyRecord(rows[0]!.row);
      ctx.audit({
        apiKeyId: record.id,
        keyPrefix: record.keyPrefix,
        scopes: record.scopes,
        expiresAt: record.expiresAt,
      });
      return record;
    } catch (error) {
      mapOrgApiKeySqlError(error);
    }
  },
});

const zOrgApiKeyRotateCommandInput = z.strictObject({
  apiKeyId: zId,
  newKeyId: zId.optional(),
  keyPrefix: z.string().regex(/^ludy_ak_[A-Za-z0-9_-]{8,16}$/),
  keySha256: z.string().regex(/^[0-9a-f]{64}$/),
  graceWindow: zOrgApiKeyGraceWindow.default('24h'),
  expiresAt: z.iso.datetime({ offset: true }).nullable().optional(),
});

const orgApiKeyRotate = defineCommand({
  name: 'kernel.api_key.rotate',
  input: zOrgApiKeyRotateCommandInput,
  risk: 'R2',
  sideEffect: 'internal',
  access: MANAGERS,
  target: (input) => ({ type: 'kernel.api_key', id: input.apiKeyId }),
  writes: [
    tableWrite(API_KEY_TABLES, 'ludy_kernel', 'api_key', [
      'org_id',
      'id',
      'name',
      'key_prefix',
      'key_sha256',
      'scopes',
      'created_by',
      'expires_at',
      'revoked_at',
      'request_count',
      'rotated_from_id',
      'created_at',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input): Promise<{ apiKey: OrgApiKeyRecord; previousKey: OrgApiKeyRecord }> => {
    assertHumanManager(ctx);
    assertApiKeyStepUp(ctx, 'rotate workspace API keys');
    if (input.expiresAt !== undefined && input.expiresAt !== null) {
      const exp = new Date(input.expiresAt);
      if (Number.isNaN(exp.getTime()) || exp.getTime() <= ctx.now.getTime()) {
        throw new DomainError('API_KEY_INVALID_EXPIRY', 422, 'API key expiry must be in the future');
      }
    }
    try {
      const { rows } = await sql<{
        result: { key: RawOrgApiKeyJson; previousKey: RawOrgApiKeyJson };
      }>`
        SELECT ludy_kernel.api_key_rotate(
          ${input.apiKeyId}::uuid,
          ${input.newKeyId ?? null}::uuid,
          ${input.keyPrefix}::text,
          ${input.keySha256}::text,
          ${input.graceWindow}::text,
          ${input.expiresAt ?? null}::timestamptz
        ) AS result
      `.execute(ctx.trx);
      const raw = rows[0]!.result;
      const apiKey = normalizeOrgApiKeyRecord(raw.key);
      const previousKey = normalizeOrgApiKeyRecord(raw.previousKey);
      ctx.audit({
        apiKeyId: apiKey.id,
        previousKeyId: previousKey.id,
        keyPrefix: apiKey.keyPrefix,
        previousKeyPrefix: previousKey.keyPrefix,
        graceWindow: input.graceWindow,
        previousExpiresAt: previousKey.expiresAt,
        previousRevokedAt: previousKey.revokedAt,
        expiresAt: apiKey.expiresAt,
      });
      return { apiKey, previousKey };
    } catch (error) {
      mapOrgApiKeySqlError(error);
    }
  },
});

const orgApiKeyRevoke = defineCommand({
  name: 'kernel.api_key.revoke',
  input: zOrgApiKeyRevokeInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  target: (input) => ({ type: 'kernel.api_key', id: input.apiKeyId }),
  // Strictly human-manager-only (no agent execution or approval). Omit `writes` because
  // `ludy_kernel.api_key_revoke(uuid)` cascades to cancel scheduled `email.api_v1` rows in
  // `ludy_kernel.mail_message` and refund quota in `ludy_email.api_daily_usage` (#11819),
  // while `@ludy/kernel` cannot import `@ludy/mod-email` manifests.
  handler: async (ctx, input): Promise<OrgApiKeyRecord> => {
    assertHumanManager(ctx);
    try {
      const { rows } = await sql<{ row: RawOrgApiKeyJson }>`
        SELECT ludy_kernel.api_key_revoke(${input.apiKeyId}::uuid) AS row
      `.execute(ctx.trx);
      const record = normalizeOrgApiKeyRecord(rows[0]!.row);
      ctx.audit({
        apiKeyId: record.id,
        keyPrefix: record.keyPrefix,
        revokedAt: record.revokedAt,
      });
      return record;
    } catch (error) {
      mapOrgApiKeySqlError(error);
    }
  },
});

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const orgApiKeyQueries: QueryDef<any, any>[] = [orgApiKeyList];
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const orgApiKeyCommands: CommandDef<any, any>[] = [orgApiKeyCreate, orgApiKeyRotate, orgApiKeyRevoke];
