// SPDX-License-Identifier: AGPL-3.0-only
// Contract schemas for scoped Social REST API keys (/api/v1/social/*, #13453).
import { oc } from '@orpc/contract';
import { z } from 'zod';
import { zId } from './schemas.ts';

export const SOCIAL_API_KEY_SCOPES = ['social:read', 'social:media', 'social:draft', 'social:publish'] as const;
export const zSocialApiKeyScope = z.enum(SOCIAL_API_KEY_SCOPES);
export type SocialApiKeyScope = z.infer<typeof zSocialApiKeyScope>;

export const SOCIAL_API_V1_PUBLISH_MODES = ['draft', 'schedule', 'immediate'] as const;
export const zSocialApiV1PublishMode = z.enum(SOCIAL_API_V1_PUBLISH_MODES);
export type SocialApiV1PublishMode = z.infer<typeof zSocialApiV1PublishMode>;

export interface SocialApiKeyRecord {
  id: string;
  name: string;
  keyPrefix: string;
  scopes: SocialApiKeyScope[];
  allowedChannelSetIds: string[];
  createdBy: string | null;
  expiresAt: string | null;
  revokedAt: string | null;
  lastUsedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export const zSocialApiKeyRecord: z.ZodType<SocialApiKeyRecord, SocialApiKeyRecord> = z.strictObject({
  id: zId,
  name: z.string(),
  keyPrefix: z.string(),
  scopes: z.array(zSocialApiKeyScope),
  allowedChannelSetIds: z.array(zId),
  createdBy: zId.nullable(),
  expiresAt: z.string().nullable(),
  revokedAt: z.string().nullable(),
  lastUsedAt: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export const zSocialApiKeyListInput = z.strictObject({});
export type SocialApiKeyListInput = z.infer<typeof zSocialApiKeyListInput>;

export interface SocialApiKeyListResult {
  items: SocialApiKeyRecord[];
}

export const zSocialApiKeyListResult: z.ZodType<SocialApiKeyListResult, SocialApiKeyListResult> = z.strictObject({
  items: z.array(zSocialApiKeyRecord),
});

export const zSocialApiKeyCreateInput = z.strictObject({
  name: z.string().trim().min(1).max(120),
  scopes: z.array(zSocialApiKeyScope).min(1).max(4),
  allowedChannelSetIds: z.array(zId).max(50).optional(),
  expiresAt: z.iso.datetime({ offset: true }).nullable().optional(),
});
export type SocialApiKeyCreateInput = z.infer<typeof zSocialApiKeyCreateInput>;

export interface SocialApiKeyCreateResult {
  apiKey: SocialApiKeyRecord;
  secret: string;
}

export const zSocialApiKeyCreateResult: z.ZodType<SocialApiKeyCreateResult, SocialApiKeyCreateResult> = z.strictObject({
  apiKey: zSocialApiKeyRecord,
  secret: z.string(),
});

export const zSocialApiKeyRevokeInput = z.strictObject({
  apiKeyId: zId,
  idempotencyKey: z.string().trim().min(1).max(200).optional(),
});
export type SocialApiKeyRevokeInput = z.infer<typeof zSocialApiKeyRevokeInput>;

const zProviderSettingsValue = z
  .record(z.string().max(100), z.json())
  .refine((v) => new TextEncoder().encode(JSON.stringify(v)).byteLength <= 16_384, 'provider settings exceed 16 KiB');

export const zSocialApiV1PostCreateInput = z.strictObject({
  channelSetId: zId.optional(),
  connectionIds: z.array(zId).max(20).optional(),
  title: z.string().max(500).nullable().optional(),
  body: z.string().max(100_000).default(''),
  linkUrl: z.url({ protocol: /^https?$/ }).max(2000).nullable().optional(),
  timeZone: z.string().min(1).max(64).optional(),
  mediaFileIds: z.array(zId).max(20).optional(),
  coverFileId: zId.nullable().optional(),
  publishMode: zSocialApiV1PublishMode,
  scheduledAt: z.iso.datetime({ offset: true }).nullable().optional(),
  idempotencyKey: z.string().trim().min(1).max(200).optional(),
  perProviderSettings: z.record(z.string().max(32), zProviderSettingsValue).optional(),
});
export type SocialApiV1PostCreateInput = z.infer<typeof zSocialApiV1PostCreateInput>;

export const socialApiKeysContract = {
  list: oc.input(zSocialApiKeyListInput).output(zSocialApiKeyListResult),
  create: oc.input(zSocialApiKeyCreateInput).output(zSocialApiKeyCreateResult),
  revoke: oc.input(zSocialApiKeyRevokeInput).output(zSocialApiKeyRecord),
};
