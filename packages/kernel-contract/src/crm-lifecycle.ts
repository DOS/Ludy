// SPDX-License-Identifier: AGPL-3.0-only
// Customer Birthday Perks and Product Consumable Reorder Cadence (#12846, Wave I2):
// - Optional customer birthday (birthMonth / birthDay / optional birthYear) on ludy_crm.party_profile
// - Optional consumable reorder_cycle_days (presets 30/60/90/180 or bounded 1..730) on ludy_crm.quote_preset
// - Deterministic due-window list (excluding opted-out, suppressed, erased, and already-reordered contacts)
// - 1-click single-use Wave F1 promo voucher issue, Email sequence enrollment, snooze, and R2 reminder send
// - Zero-PII wake/MCP read shapes and metered Dy/Uy AI draft result shapes
import { z } from 'zod';
import { zId, zLocalDate, zMoney } from './schemas.ts';

export const LIFECYCLE_REMINDER_KINDS = ['birthday', 'reorder'] as const;
export type LifecycleReminderKind = (typeof LIFECYCLE_REMINDER_KINDS)[number];
export const zLifecycleReminderKind = z.enum(LIFECYCLE_REMINDER_KINDS);

export const LIFECYCLE_ACTION_KINDS = [
  'voucher_issued',
  'sequence_enrolled',
  'message_sent',
  'snoozed',
  'dismissed',
] as const;
export type LifecycleActionKind = (typeof LIFECYCLE_ACTION_KINDS)[number];
export const zLifecycleActionKind = z.enum(LIFECYCLE_ACTION_KINDS);

export const LIFECYCLE_BIRTHDAY_WINDOWS = ['upcoming_7d', 'this_month'] as const;
export type LifecycleBirthdayWindow = (typeof LIFECYCLE_BIRTHDAY_WINDOWS)[number];

export const REORDER_CYCLE_PRESETS = [30, 60, 90, 180] as const;
export const REORDER_CYCLE_MIN_DAYS = 1;
export const REORDER_CYCLE_MAX_DAYS = 730;
export const BIRTHDAY_LOOKAHEAD_DAYS = 7;
export const REORDER_LOOKBACK_DAYS = 60;
export const LIFECYCLE_SNOOZE_DAYS = [7, 14, 30] as const;
export type LifecycleSnoozeDays = (typeof LIFECYCLE_SNOOZE_DAYS)[number];
export const LIFECYCLE_LIST_LIMIT_MAX = 100;
export const LIFECYCLE_DEFAULT_VOUCHER_PERCENT = '10';
export const LIFECYCLE_DEFAULT_VOUCHER_VALIDITY_DAYS = 14;
export const LIFECYCLE_VOUCHER_VALIDITY_MIN_DAYS = 1;
export const LIFECYCLE_VOUCHER_VALIDITY_MAX_DAYS = 180;
export const LIFECYCLE_CYCLE_KEY_MAX = 120;
export const LIFECYCLE_SUBJECT_MAX = 160;
export const LIFECYCLE_BODY_MAX = 2000;
export const LIFECYCLE_AI_OUTCOMES = ['used', 'off', 'busy', 'budget', 'refused', 'failed'] as const;
export type LifecycleAiOutcome = (typeof LIFECYCLE_AI_OUTCOMES)[number];

export function isValidBirthdayParts(
  month: number | null | undefined,
  day: number | null | undefined,
  year: number | null | undefined,
): boolean {
  if (month == null && day == null && year == null) return true;
  if (month == null || day == null) return false;
  if (!Number.isInteger(month) || month < 1 || month > 12) return false;
  if (!Number.isInteger(day) || day < 1 || day > 31) return false;
  if (year != null && (!Number.isInteger(year) || year < 1900 || year > 2100)) return false;
  if (month === 4 || month === 6 || month === 9 || month === 11) return day <= 30;
  if (month === 2) {
    if (year == null) return day <= 29;
    const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
    return day <= (leap ? 29 : 28);
  }
  return true;
}

export const zLifecycleDueListInput = z.strictObject({
  kind: z.enum(['all', ...LIFECYCLE_REMINDER_KINDS]).optional(),
  birthdayWindow: z.enum(LIFECYCLE_BIRTHDAY_WINDOWS).optional(),
  includeActed: z.boolean().optional(),
  limit: z.number().int().min(1).max(LIFECYCLE_LIST_LIMIT_MAX).optional(),
  offset: z.number().int().min(0).max(5000).optional(),
});
export type LifecycleDueListInput = z.infer<typeof zLifecycleDueListInput>;

export const zLifecycleCheckoutOption = z.strictObject({
  slug: z.string().min(1).max(120),
  title: z.string().min(1).max(200),
});
export type LifecycleCheckoutOption = z.infer<typeof zLifecycleCheckoutOption>;

export const zLifecycleDueItem = z.strictObject({
  kind: zLifecycleReminderKind,
  partyId: zId,
  contactPointId: zId.nullable(),
  partyName: z.string(),
  email: z.string().nullable(),
  phone: z.string().nullable(),
  cycleKey: z.string().min(1).max(LIFECYCLE_CYCLE_KEY_MAX),
  dueOn: zLocalDate,
  daysDelta: z.number().int(),
  birthMonth: z.number().int().min(1).max(12).nullable(),
  birthDay: z.number().int().min(1).max(31).nullable(),
  birthYear: z.number().int().min(1900).max(2100).nullable(),
  quotePresetId: zId.nullable(),
  itemName: z.string().nullable(),
  reorderCycleDays: z.number().int().min(REORDER_CYCLE_MIN_DAYS).max(REORDER_CYCLE_MAX_DAYS).nullable(),
  sourceOrderId: zId.nullable(),
  lastOrderNumber: z.string().nullable(),
  lastOrderPaidOn: zLocalDate.nullable(),
  suggestedCheckoutSlug: z.string().nullable(),
  existingAction: zLifecycleActionKind.nullable(),
  existingPromoCodeId: zId.nullable(),
  existingPromoCode: z.string().nullable(),
  existingSnoozedUntil: z.string().nullable(),
});
export type LifecycleDueItem = z.infer<typeof zLifecycleDueItem>;

export const zLifecycleDueListResult = z.strictObject({
  items: z.array(zLifecycleDueItem),
  birthdayCount: z.number().int().min(0),
  reorderCount: z.number().int().min(0),
  total: z.number().int().min(0),
  availableCheckoutSlugs: z.array(zLifecycleCheckoutOption),
});
export type LifecycleDueListResult = z.infer<typeof zLifecycleDueListResult>;

export const zLifecycleIssueVoucherInput = z.strictObject({
  partyId: zId,
  kind: zLifecycleReminderKind,
  cycleKey: z.string().trim().min(1).max(LIFECYCLE_CYCLE_KEY_MAX),
  dueOn: zLocalDate,
  quotePresetId: zId.nullable().optional(),
  sourceOrderId: zId.nullable().optional(),
  discountKind: z.enum(['percent', 'fixed']).default('percent'),
  discountValue: zMoney.default(LIFECYCLE_DEFAULT_VOUCHER_PERCENT),
  currency: z.string().trim().regex(/^[A-Z]{3}$/).optional(),
  minOrderAmount: zMoney.nullable().optional(),
  maxDiscountAmount: zMoney.nullable().optional(),
  validityDays: z.number().int().min(LIFECYCLE_VOUCHER_VALIDITY_MIN_DAYS).max(LIFECYCLE_VOUCHER_VALIDITY_MAX_DAYS).optional(),
});
export type LifecycleIssueVoucherInput = z.infer<typeof zLifecycleIssueVoucherInput>;

export const zLifecycleIssueVoucherResult = z.strictObject({
  reminderId: zId,
  promoCodeId: zId,
  code: z.string(),
  discountKind: z.enum(['percent', 'fixed']),
  discountValue: z.string(),
  currency: z.string().nullable(),
  expiresAt: z.string(),
  alreadyIssued: z.boolean(),
});
export type LifecycleIssueVoucherResult = z.infer<typeof zLifecycleIssueVoucherResult>;

export const zLifecycleEnrollSequenceInput = z.strictObject({
  partyId: zId,
  kind: zLifecycleReminderKind,
  cycleKey: z.string().trim().min(1).max(LIFECYCLE_CYCLE_KEY_MAX),
  dueOn: zLocalDate,
  quotePresetId: zId.nullable().optional(),
  sourceOrderId: zId.nullable().optional(),
  sequenceId: zId,
});
export type LifecycleEnrollSequenceInput = z.infer<typeof zLifecycleEnrollSequenceInput>;

export const zLifecycleEnrollSequenceResult = z.strictObject({
  reminderId: zId,
  sequenceId: zId,
  enrolled: z.boolean(),
  alreadyEnrolled: z.boolean(),
});
export type LifecycleEnrollSequenceResult = z.infer<typeof zLifecycleEnrollSequenceResult>;

export const zLifecycleSnoozeInput = z.strictObject({
  partyId: zId,
  kind: zLifecycleReminderKind,
  cycleKey: z.string().trim().min(1).max(LIFECYCLE_CYCLE_KEY_MAX),
  dueOn: zLocalDate,
  quotePresetId: zId.nullable().optional(),
  sourceOrderId: zId.nullable().optional(),
  days: z.union([z.literal(7), z.literal(14), z.literal(30)]),
});
export type LifecycleSnoozeInput = z.infer<typeof zLifecycleSnoozeInput>;

export const zLifecycleSnoozeResult = z.strictObject({
  reminderId: zId,
  snoozedUntil: z.string(),
});
export type LifecycleSnoozeResult = z.infer<typeof zLifecycleSnoozeResult>;

export const zLifecycleSendReminderInput = z.strictObject({
  partyId: zId,
  contactPointId: zId.nullable().optional(),
  kind: zLifecycleReminderKind,
  cycleKey: z.string().trim().min(1).max(LIFECYCLE_CYCLE_KEY_MAX),
  dueOn: zLocalDate,
  quotePresetId: zId.nullable().optional(),
  sourceOrderId: zId.nullable().optional(),
  promoCodeId: zId.nullable().optional(),
  checkoutSlug: z.string().trim().regex(/^[a-z0-9][a-z0-9-]{0,119}$/).nullable().optional(),
  subject: z.string().trim().min(1).max(LIFECYCLE_SUBJECT_MAX).optional(),
  body: z.string().trim().min(1).max(LIFECYCLE_BODY_MAX).optional(),
  locale: z.enum(['vi', 'en']).optional(),
});
export type LifecycleSendReminderInput = z.infer<typeof zLifecycleSendReminderInput>;

export const zLifecycleSendReminderResult = z.strictObject({
  reminderId: zId,
  mailMessageId: zId,
  promoCode: z.string().nullable(),
  checkoutPath: z.string().nullable(),
  sentAt: z.string(),
});
export type LifecycleSendReminderResult = z.infer<typeof zLifecycleSendReminderResult>;

export const zLifecycleSuggestMessageInput = z.strictObject({
  partyId: zId,
  kind: zLifecycleReminderKind,
  quotePresetId: zId.nullable().optional(),
  promoCodeId: zId.nullable().optional(),
  checkoutSlug: z.string().trim().regex(/^[a-z0-9][a-z0-9-]{0,119}$/).nullable().optional(),
  locale: z.enum(['vi', 'en']).optional(),
});
export type LifecycleSuggestMessageInput = z.infer<typeof zLifecycleSuggestMessageInput>;

export const zLifecycleSuggestMessageResult = z.strictObject({
  ai: z.enum(LIFECYCLE_AI_OUTCOMES),
  tainted: z.boolean(),
  subject: z.string(),
  body: z.string(),
  checkoutPath: z.string().nullable(),
  promoCode: z.string().nullable(),
});
export type LifecycleSuggestMessageResult = z.infer<typeof zLifecycleSuggestMessageResult>;

export const zLifecycleSuggestBirthdayCampaignInput = z.strictObject({
  month: z.number().int().min(1).max(12).optional(),
  channel: z.enum(['email', 'zalo_oa']).default('email'),
  locale: z.enum(['vi', 'en']).optional(),
});
export type LifecycleSuggestBirthdayCampaignInput = z.infer<typeof zLifecycleSuggestBirthdayCampaignInput>;

export const zLifecycleSuggestBirthdayCampaignResult = z.strictObject({
  ai: z.enum(LIFECYCLE_AI_OUTCOMES),
  tainted: z.boolean(),
  month: z.number().int().min(1).max(12),
  channel: z.enum(['email', 'zalo_oa']),
  eligibleCount: z.number().int().min(0),
  title: z.string(),
  subject: z.string(),
  previewText: z.string(),
  bodyMarkdown: z.string(),
  ctaLabel: z.string(),
  checkoutPath: z.string().nullable(),
});
export type LifecycleSuggestBirthdayCampaignResult = z.infer<typeof zLifecycleSuggestBirthdayCampaignResult>;

export const zCrmSegmentLifecyclePartiesInput = z.strictObject({
  birthdayMonth: z.union([z.literal('current'), z.number().int().min(1).max(12)]).optional(),
  reorderDue: z.boolean().optional(),
  afterPartyId: zId.optional(),
}).refine((v) => v.birthdayMonth !== undefined || v.reorderDue === true, {
  message: 'birthdayMonth or reorderDue is required',
});
export type CrmSegmentLifecyclePartiesInput = z.infer<typeof zCrmSegmentLifecyclePartiesInput>;

export const zCrmSegmentLifecyclePartiesResult = z.strictObject({
  partyIds: z.array(zId),
  nextAfterPartyId: zId.nullable().optional(),
});
export type CrmSegmentLifecyclePartiesResult = z.infer<typeof zCrmSegmentLifecyclePartiesResult>;

// Zero-PII wake read output for crm.wake.lifecycle_due (ids, closed kind enum, Vietnam due_on date only).
export const zEngageWakeLifecycleDueItem = z.strictObject({
  partyId: zId,
  kind: zLifecycleReminderKind,
  dueOn: zLocalDate,
  cycleKey: z.string().min(1).max(LIFECYCLE_CYCLE_KEY_MAX),
  quotePresetId: zId.nullable(),
  sourceOrderId: zId.nullable(),
});
export type EngageWakeLifecycleDueItem = z.infer<typeof zEngageWakeLifecycleDueItem>;

export const zEngageWakeLifecycleDue = z.strictObject({
  items: z.array(zEngageWakeLifecycleDueItem).max(100),
});
export type EngageWakeLifecycleDue = z.infer<typeof zEngageWakeLifecycleDue>;

// Zero-PII MCP read for Dy/Uy (`crm.mcp.lifecycle_due`): ids, enums, dates, numeric cycle days, and published /p/<slug> slugs only (zero names, emails, phones, or notes).
export const zMcpLifecycleDueInput = z.strictObject({
  kind: z.enum(['all', ...LIFECYCLE_REMINDER_KINDS]).optional(),
  limit: z.number().int().min(1).max(50).optional(),
});
export type McpLifecycleDueInput = z.infer<typeof zMcpLifecycleDueInput>;

export const zMcpLifecycleDueQueryInput = zMcpLifecycleDueInput.extend({
  offset: z.number().int().min(0).max(5000).optional(),
});
export type McpLifecycleDueQueryInput = z.infer<typeof zMcpLifecycleDueQueryInput>;

export const zMcpLifecycleDueItem = z.strictObject({
  partyId: zId,
  contactPointId: zId,
  kind: zLifecycleReminderKind,
  dueOn: zLocalDate,
  daysDelta: z.number().int(),
  cycleKey: z.string().min(1).max(LIFECYCLE_CYCLE_KEY_MAX),
  quotePresetId: zId.nullable(),
  reorderCycleDays: z.number().int().min(REORDER_CYCLE_MIN_DAYS).max(REORDER_CYCLE_MAX_DAYS).nullable(),
  sourceOrderId: zId.nullable(),
  hasEmail: z.boolean(),
});
export type McpLifecycleDueItem = z.infer<typeof zMcpLifecycleDueItem>;

export const zMcpLifecycleDueResult = z.strictObject({
  tainted: z.literal(true),
  birthdayCount: z.number().int().min(0),
  reorderCount: z.number().int().min(0),
  checkoutSlugs: z.array(z.string().min(1).max(120)).max(20),
  items: z.array(zMcpLifecycleDueItem).max(50),
});
export type McpLifecycleDueResult = z.infer<typeof zMcpLifecycleDueResult>;
