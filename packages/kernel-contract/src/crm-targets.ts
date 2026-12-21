// SPDX-License-Identifier: AGPL-3.0-only
// Target Accounts, Contact Lifecycle Stage, and Monthly/Quarterly Sales Revenue Targets (#9551 Slice 2):
// - Party lifecycle stage ('target' | 'lead' | 'prospect' | 'customer' | 'churned') and Target Account tier
//   ('a' | 'b' | 'c' | null) live in ludy_crm.party_profile (never altering ludy_kernel.party).
// - Monthly/quarterly org and member revenue targets live in ludy_crm.sales_target in the org's base_currency decimal strings (#11193).
import { z } from 'zod';
import { zId, zLocalDate } from './schemas.ts';

const zTargetCurrency = z.string().regex(/^[A-Z]{3}$/, 'ISO 4217 currency code');

export const PARTY_LIFECYCLE_STAGES = ['target', 'lead', 'prospect', 'customer', 'churned'] as const;
export type PartyLifecycleStage = (typeof PARTY_LIFECYCLE_STAGES)[number];
export const zPartyLifecycleStage = z.enum(PARTY_LIFECYCLE_STAGES);

export const TARGET_ACCOUNT_TIERS = ['a', 'b', 'c'] as const;
export type TargetAccountTier = (typeof TARGET_ACCOUNT_TIERS)[number];
export const zTargetAccountTier = z.enum(TARGET_ACCOUNT_TIERS);

export const PARTY_PROFILE_NOTES_MAX = 2000;

export const zPartyProfile = z.strictObject({
  id: zId,
  partyId: zId,
  lifecycleStage: zPartyLifecycleStage,
  targetTier: zTargetAccountTier.nullable(),
  targetOwnerUserId: zId.nullable(),
  targetNotes: z.string().nullable(),
  updatedAt: z.string(),
});
export type PartyProfile = z.infer<typeof zPartyProfile>;

export const zPartyProfileGetInput = z.strictObject({
  partyId: zId,
});
export type PartyProfileGetInput = z.infer<typeof zPartyProfileGetInput>;

export const zPartyProfileSetInput = z.strictObject({
  partyId: zId,
  lifecycleStage: zPartyLifecycleStage,
  targetTier: zTargetAccountTier.nullable().optional(),
  targetOwnerUserId: zId.nullable().optional(),
  targetNotes: z.string().max(PARTY_PROFILE_NOTES_MAX).nullable().optional(),
});
export type PartyProfileSetInput = z.infer<typeof zPartyProfileSetInput>;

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
