// SPDX-License-Identifier: AGPL-3.0-only
// Target Accounts, Contact Lifecycle Stage, and Monthly/Quarterly Sales Revenue Targets (#9551 Slice 2):
// - Party lifecycle stage ('target' | 'lead' | 'prospect' | 'customer' | 'churned') and Target Account tier
//   ('a' | 'b' | 'c' | null) live in ludy_crm.party_profile (never altering ludy_kernel.party).
// - Monthly/quarterly org and member revenue targets live in ludy_crm.sales_target in the org's base_currency decimal strings (#11193).
import { z } from 'zod';
import { isValidBirthdayParts } from './crm-lifecycle.ts';
import { zId, zLocalDate } from './schemas.ts';

const zTargetCurrency = z.string().regex(/^[A-Z]{3}$/, 'ISO 4217 currency code');

export const PARTY_LIFECYCLE_STAGES = ['target', 'lead', 'prospect', 'customer', 'churned'] as const;
export type PartyLifecycleStage = (typeof PARTY_LIFECYCLE_STAGES)[number];
export const zPartyLifecycleStage = z.enum(PARTY_LIFECYCLE_STAGES);

export const TARGET_ACCOUNT_TIERS = ['a', 'b', 'c'] as const;
export type TargetAccountTier = (typeof TARGET_ACCOUNT_TIERS)[number];
export const zTargetAccountTier = z.enum(TARGET_ACCOUNT_TIERS);

export const PARTY_PROFILE_NOTES_MAX = 2000;
export const PARTY_TAG_MAX_LENGTH = 50;
export const PARTY_TAGS_MAX_PER_PARTY = 50;
export const PARTY_BULK_TAGS_MAX = 20;
export const PARTY_BULK_MAX = 100;

/**
 * Normalizes a single CRM contact/company tag: collapses internal whitespace, trims ends,
 * rejects empty strings, control characters, and lengths above PARTY_TAG_MAX_LENGTH.
 */
export function normalizePartyTag(raw: string): string | null {
  const collapsed = raw.replace(/\s+/g, ' ').trim();
  if (collapsed === '' || collapsed.length > PARTY_TAG_MAX_LENGTH || /\p{Cc}/u.test(collapsed)) {
    return null;
  }
  return collapsed;
}

/**
 * Normalizes, case-insensitively deduplicates (preserving first-seen casing), and deterministically sorts
 * a tag list. Returns null if any tag is invalid.
 */
export function normalizePartyTags(raws: readonly string[]): string[] | null {
  const seen = new Map<string, string>();
  for (const raw of raws) {
    const normalized = normalizePartyTag(raw);
    if (normalized === null) return null;
    const key = normalized.toLowerCase();
    if (!seen.has(key)) seen.set(key, normalized);
  }
  return [...seen.values()].sort((a, b) => {
    const la = a.toLowerCase();
    const lb = b.toLowerCase();
    if (la < lb) return -1;
    if (la > lb) return 1;
    return a < b ? -1 : a > b ? 1 : 0;
  });
}

export const zPartyProfile = z.strictObject({
  id: zId,
  partyId: zId,
  lifecycleStage: zPartyLifecycleStage,
  targetTier: zTargetAccountTier.nullable(),
  targetOwnerUserId: zId.nullable(),
  targetNotes: z.string().nullable(),
  tags: z.array(z.string()).optional(),
  priceListId: zId.nullable().optional(),
  birthMonth: z.number().int().min(1).max(12).nullable().optional(),
  birthDay: z.number().int().min(1).max(31).nullable().optional(),
  birthYear: z.number().int().min(1900).max(2100).nullable().optional(),
  archivedAt: z.string().nullable().optional(),
  updatedAt: z.string(),
});
export type PartyProfile = z.infer<typeof zPartyProfile>;

export const zPartyProfileGetInput = z.strictObject({
  partyId: zId,
});
export type PartyProfileGetInput = z.infer<typeof zPartyProfileGetInput>;

export const zPartyProfileSetInput = z
  .strictObject({
    partyId: zId,
    lifecycleStage: zPartyLifecycleStage,
    targetTier: zTargetAccountTier.nullable().optional(),
    targetOwnerUserId: zId.nullable().optional(),
    targetNotes: z.string().max(PARTY_PROFILE_NOTES_MAX).nullable().optional(),
    tags: z.array(z.string().max(PARTY_TAG_MAX_LENGTH)).max(PARTY_TAGS_MAX_PER_PARTY).optional(),
    birthMonth: z.number().int().min(1).max(12).nullable().optional(),
    birthDay: z.number().int().min(1).max(31).nullable().optional(),
    birthYear: z.number().int().min(1900).max(2100).nullable().optional(),
  })
  .superRefine((v, ctx) => {
    const anyProvided = v.birthMonth !== undefined || v.birthDay !== undefined || v.birthYear !== undefined;
    if (!anyProvided) return;
    if (!isValidBirthdayParts(v.birthMonth ?? null, v.birthDay ?? null, v.birthYear ?? null)) {
      ctx.addIssue({
        code: 'custom',
        path: ['birthDay'],
        message: 'Ngày/tháng/năm sinh không hợp lệ',
      });
    }
  });
export type PartyProfileSetInput = z.infer<typeof zPartyProfileSetInput>;

const zPartyBulkIds = z.array(zId).min(1).max(PARTY_BULK_MAX);
const zPartyBulkTagList = z.array(z.string().trim().min(1).max(PARTY_TAG_MAX_LENGTH)).min(1).max(PARTY_BULK_TAGS_MAX);

export const PARTY_BULK_ACTIONS = [
  'add_tags',
  'remove_tags',
  'assign_owner',
  'set_lifecycle_stage',
  'archive',
  'unarchive',
] as const;
export type PartyBulkAction = (typeof PARTY_BULK_ACTIONS)[number];

export const zPartyBulkAddTags = z.strictObject({
  action: z.literal('add_tags'),
  partyIds: zPartyBulkIds,
  tags: zPartyBulkTagList,
});
export const zPartyBulkRemoveTags = z.strictObject({
  action: z.literal('remove_tags'),
  partyIds: zPartyBulkIds,
  tags: zPartyBulkTagList,
});
export const zPartyBulkAssignOwner = z.strictObject({
  action: z.literal('assign_owner'),
  partyIds: zPartyBulkIds,
  ownerUserId: zId.nullable(),
});
export const zPartyBulkSetLifecycleStage = z.strictObject({
  action: z.literal('set_lifecycle_stage'),
  partyIds: zPartyBulkIds,
  lifecycleStage: zPartyLifecycleStage,
});
export const zPartyBulkArchive = z.strictObject({
  action: z.literal('archive'),
  partyIds: zPartyBulkIds,
});
export const zPartyBulkUnarchive = z.strictObject({
  action: z.literal('unarchive'),
  partyIds: zPartyBulkIds,
});

export const zPartyBulkUpdate = z.discriminatedUnion('action', [
  zPartyBulkAddTags,
  zPartyBulkRemoveTags,
  zPartyBulkAssignOwner,
  zPartyBulkSetLifecycleStage,
  zPartyBulkArchive,
  zPartyBulkUnarchive,
]);
export type PartyBulkUpdate = z.infer<typeof zPartyBulkUpdate>;

export const zPartyBulkUpdateResult = z.strictObject({
  updatedIds: z.array(zId),
  skippedIds: z.array(zId),
});
export type PartyBulkUpdateResult = z.infer<typeof zPartyBulkUpdateResult>;

export const SALES_TARGET_PERIOD_KINDS = ['month', 'quarter'] as const;
export type SalesTargetPeriodKind = (typeof SALES_TARGET_PERIOD_KINDS)[number];
export const zSalesTargetPeriodKind = z.enum(SALES_TARGET_PERIOD_KINDS);

export const SALES_TARGET_SCOPE_KINDS = ['org', 'member'] as const;
export type SalesTargetScopeKind = (typeof SALES_TARGET_SCOPE_KINDS)[number];
export const zSalesTargetScopeKind = z.enum(SALES_TARGET_SCOPE_KINDS);

// Decimal string matching numeric(18, 2), non-negative, never a JS float.
export const zSalesTargetAmount = z.string().trim().regex(/^\d{1,16}(\.\d{1,2})?$/, 'decimal string');

export const zSalesTarget = z.strictObject({
  id: zId,
  periodKind: zSalesTargetPeriodKind,
  periodStart: zLocalDate,
  periodEnd: zLocalDate,
  scopeKind: zSalesTargetScopeKind,
  userId: zId.nullable(),
  targetAmount: z.string(),
  currency: zTargetCurrency,
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type SalesTarget = z.infer<typeof zSalesTarget>;

export const zSalesTargetUpsertInput = z
  .strictObject({
    periodKind: zSalesTargetPeriodKind,
    periodStart: zLocalDate,
    scopeKind: zSalesTargetScopeKind,
    userId: zId.nullable().optional(),
    targetAmount: zSalesTargetAmount,
  })
  .refine(
    (v) => (v.scopeKind === 'org' ? v.userId === undefined || v.userId === null : typeof v.userId === 'string'),
    {
      message: 'Mục tiêu theo tổ chức không chọn nhân sự; mục tiêu cá nhân cần chọn nhân sự',
      path: ['userId'],
    },
  );
export type SalesTargetUpsertInput = z.infer<typeof zSalesTargetUpsertInput>;

export const zSalesTargetDeleteInput = z.strictObject({
  targetId: zId,
});
export type SalesTargetDeleteInput = z.infer<typeof zSalesTargetDeleteInput>;

export const zSalesTargetDeleted = z.strictObject({
  targetId: zId,
  deleted: z.literal(true),
});
export type SalesTargetDeleted = z.infer<typeof zSalesTargetDeleted>;

export const zSalesTargetProgressQuery = z.strictObject({
  periodKind: zSalesTargetPeriodKind.optional(),
  periodStart: zLocalDate.optional(),
});
export type SalesTargetProgressQuery = z.infer<typeof zSalesTargetProgressQuery>;

export const zSalesTargetMemberOption = z.strictObject({
  userId: zId,
  name: z.string(),
  role: z.enum(['owner', 'admin', 'member', 'viewer']),
});
export type SalesTargetMemberOption = z.infer<typeof zSalesTargetMemberOption>;

export const zSalesTargetAttainmentRow = z.strictObject({
  targetId: zId.nullable(),
  scopeKind: zSalesTargetScopeKind,
  userId: zId.nullable(),
  memberName: z.string().nullable(),
  targetAmount: z.string().nullable(),
  actualWonAmount: z.string(),
  wonCount: z.number().int().nonnegative(),
  openPipelineAmount: z.string(),
  openCount: z.number().int().nonnegative(),
  remainingAmount: z.string().nullable(),
  attainmentPct: z.string().nullable(),
  currency: zTargetCurrency,
});
export type SalesTargetAttainmentRow = z.infer<typeof zSalesTargetAttainmentRow>;

export const zSalesTargetProgress = z.strictObject({
  periodKind: zSalesTargetPeriodKind,
  periodStart: zLocalDate,
  periodEnd: zLocalDate,
  currency: zTargetCurrency,
  otherCurrencyCount: z.number().int().min(0).optional(),
  otherCurrencies: z.array(zTargetCurrency).optional(),
  org: zSalesTargetAttainmentRow,
  members: z.array(zSalesTargetAttainmentRow),
  memberOptions: z.array(zSalesTargetMemberOption),
});
export type SalesTargetProgress = z.infer<typeof zSalesTargetProgress>;
