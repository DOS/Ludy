// SPDX-License-Identifier: AGPL-3.0-only
// Contract schemas for unified organization REST API keys (ludy_kernel.api_key, #10368).
import { z } from 'zod';
import { zId } from './schemas.ts';

export const ORG_API_KEY_SCOPES = ['email:send', 'email:read', 'email:contacts'] as const;
export type OrgApiKeyScope = (typeof ORG_API_KEY_SCOPES)[number];
export const zOrgApiKeyScope = z.enum(ORG_API_KEY_SCOPES);

export const ORG_API_KEY_MAX_ACTIVE = 50;

export const ORG_API_KEY_GRACE_WINDOWS = ['immediate', '24h', '72h'] as const;
export type OrgApiKeyGraceWindow = (typeof ORG_API_KEY_GRACE_WINDOWS)[number];
export const zOrgApiKeyGraceWindow = z.enum(ORG_API_KEY_GRACE_WINDOWS);

export const zOrgApiKeyRecord = z.strictObject({
  id: zId,
  name: z.string(),
  keyPrefix: z.string(),
  scopes: z.array(zOrgApiKeyScope),
  createdBy: zId.nullable(),
  expiresAt: z.iso.datetime({ offset: true }).nullable(),
  revokedAt: z.iso.datetime({ offset: true }).nullable(),
  lastUsedAt: z.iso.datetime({ offset: true }).nullable(),
  requestCount: z.number().int().min(0),
  rotatedFromId: zId.nullable(),
  createdAt: z.iso.datetime({ offset: true }),
  updatedAt: z.iso.datetime({ offset: true }),
});
export type OrgApiKeyRecord = z.infer<typeof zOrgApiKeyRecord>;

export const zOrgApiKeyListInput = z.strictObject({});
export type OrgApiKeyListInput = z.infer<typeof zOrgApiKeyListInput>;

export const zOrgApiKeyListResult = z.strictObject({
  items: z.array(zOrgApiKeyRecord),
});
export type OrgApiKeyListResult = z.infer<typeof zOrgApiKeyListResult>;

export const zOrgApiKeyCreateInput = z.strictObject({
  name: z.string().trim().min(1).max(120),
  scopes: z.array(zOrgApiKeyScope).min(1).max(ORG_API_KEY_SCOPES.length),
  expiresAt: z.iso.datetime({ offset: true }).nullable().optional(),
});
export type OrgApiKeyCreateInput = z.infer<typeof zOrgApiKeyCreateInput>;

export const zOrgApiKeyCreateResult = z.strictObject({
  apiKey: zOrgApiKeyRecord,
  secret: z.string().regex(/^ludy_ak_[A-Za-z0-9_-]{32,64}$/),
});
export type OrgApiKeyCreateResult = z.infer<typeof zOrgApiKeyCreateResult>;

// Carries no idempotencyKey (matching org.apiKeys.create and email.domains.add): the secret is
// minted fresh at the RPC edge and never stored in idempotency_key.response; a retry after a lost
// response is refused deterministically with API_KEY_ALREADY_ROTATED (grace) or API_KEY_ALREADY_REVOKED (immediate).
export const zOrgApiKeyRotateInput = z.strictObject({
  apiKeyId: zId,
  graceWindow: zOrgApiKeyGraceWindow.default('24h'),
  expiresAt: z.iso.datetime({ offset: true }).nullable().optional(),
});
export type OrgApiKeyRotateInput = z.infer<typeof zOrgApiKeyRotateInput>;

export const zOrgApiKeyRotateResult = z.strictObject({
  apiKey: zOrgApiKeyRecord,
  previousKey: zOrgApiKeyRecord,
  secret: z.string().regex(/^ludy_ak_[A-Za-z0-9_-]{32,64}$/),
});
export type OrgApiKeyRotateResult = z.infer<typeof zOrgApiKeyRotateResult>;

export const zOrgApiKeyRevokeInput = z.strictObject({
  apiKeyId: zId,
  idempotencyKey: zId.optional(),
});
export type OrgApiKeyRevokeInput = z.infer<typeof zOrgApiKeyRevokeInput>;
