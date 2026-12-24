// SPDX-License-Identifier: AGPL-3.0-only
// CRM recurring retainers and auto-renewal pipeline contract (#12304, Wave E2):
// zero-setup recurring schedule on won deals or confirmed sales orders, deterministic renewal
// cycle date math (month-end clamped), and human-approved renewal quote + check-in proposal schemas.
import { z } from 'zod';
import { zApprovedCall } from './engage-proposals.ts';
import { QUOTE_LINES_MAX, zQuoteLineInput } from './crm-quotes.ts';
import { zBaseCurrency, zId, zLocalDate, zMoney } from './schemas.ts';

export const RETAINER_SOURCE_KINDS = ['deal', 'sales_order'] as const;
export type RetainerSourceKind = (typeof RETAINER_SOURCE_KINDS)[number];

export const RETAINER_CADENCES = ['monthly', 'quarterly', 'annual'] as const;
export type RetainerCadence = (typeof RETAINER_CADENCES)[number];

export const RETAINER_STATUSES = ['active', 'paused', 'cancelled'] as const;
export type RetainerStatus = (typeof RETAINER_STATUSES)[number];

export const RETAINER_CYCLE_STATUSES = ['open', 'proposal_pending', 'quoted', 'won', 'lost', 'skipped'] as const;
export type RetainerCycleStatus = (typeof RETAINER_CYCLE_STATUSES)[number];

export const RETAINER_CYCLE_AI_ORIGINS = ['ai', 'deterministic'] as const;
export type RetainerCycleAiOrigin = (typeof RETAINER_CYCLE_AI_ORIGINS)[number];

export const RETAINER_DEFAULT_LEAD_DAYS = 14;
export const RETAINER_LEAD_DAYS_MAX = 90;
export const RETAINER_TITLE_MAX = 200;
export const RETAINER_NOTES_MAX = 1000;
export const RETAINER_CANCEL_REASON_MAX = 500;
export const RETAINER_CHECKIN_DRAFT_MAX = 2000;
export const RETAINER_LIST_LIMIT_MAX = 200;

const CADENCE_MONTHS: Readonly<Record<RetainerCadence, number>> = {
  monthly: 1,
  quarterly: 3,
  annual: 12,
};

// Pure UTC calendar arithmetic for YYYY-MM-DD dates with month-end clamping.
// Passing anchorDay (1-31) preserves the original anniversary day across short months
// (e.g. 2027-01-31 + monthly with anchorDay=31 -> 2027-02-28 -> 2027-03-31;
//  2028-02-29 + annual with anchorDay=29 -> 2029-02-28 -> ... -> 2032-02-29).
export function advanceRetainerDate(dateIso: string, cadence: RetainerCadence, anchorDay?: number): string {
  const [yStr, mStr, dStr] = dateIso.split('-');
  const year = Number(yStr);
  const monthIndex = Number(mStr) - 1;
  const day = Number(dStr);
  if (!Number.isInteger(year) || !Number.isInteger(monthIndex) || !Number.isInteger(day)) {
    throw new RangeError(`Invalid retainer date: ${dateIso}`);
  }
  const targetDay = anchorDay !== undefined && Number.isInteger(anchorDay) && anchorDay >= 1 && anchorDay <= 31 ? anchorDay : day;
  const totalMonths = year * 12 + monthIndex + CADENCE_MONTHS[cadence];
  const nextYear = Math.floor(totalMonths / 12);
  const nextMonthIndex = totalMonths - nextYear * 12;
  const lastDayOfNextMonth = new Date(Date.UTC(nextYear, nextMonthIndex + 1, 0)).getUTCDate();
  const clampedDay = Math.min(targetDay, lastDayOfNextMonth);
  const yyyy = String(nextYear).padStart(4, '0');
  const mm = String(nextMonthIndex + 1).padStart(2, '0');
  const dd = String(clampedDay).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

// Subtracts non-negative integer days from a YYYY-MM-DD calendar date in UTC.
export function subtractRetainerDays(dateIso: string, days: number): string {
  const [yStr, mStr, dStr] = dateIso.split('-');
  const dt = new Date(Date.UTC(Number(yStr), Number(mStr) - 1, Number(dStr) - days));
  const yyyy = String(dt.getUTCFullYear()).padStart(4, '0');
  const mm = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(dt.getUTCDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

export const zRetainerCadence = z.enum(RETAINER_CADENCES);
export const zRetainerStatus = z.enum(RETAINER_STATUSES);
export const zRetainerSourceKind = z.enum(RETAINER_SOURCE_KINDS);
export const zRetainerCycleStatus = z.enum(RETAINER_CYCLE_STATUSES);
export const zRetainerCycleAiOrigin = z.enum(RETAINER_CYCLE_AI_ORIGINS);

export const zRetainerCreate = z
  .strictObject({
    sourceKind: zRetainerSourceKind,
    sourceDealId: zId.optional(),
    sourceOrderId: zId.optional(),
    title: z.string().trim().min(1).max(RETAINER_TITLE_MAX).optional(),
    cadence: zRetainerCadence,
    nextRenewalDate: zLocalDate.optional(),
    leadDays: z.number().int().min(0).max(RETAINER_LEAD_DAYS_MAX).optional(),
    targetPipelineId: zId.nullable().optional(),
    targetStageId: zId.nullable().optional(),
    ownerUserId: zId.nullable().optional(),
    amount: zMoney.optional(),
    currency: zBaseCurrency.optional(),
    notes: z.string().trim().max(RETAINER_NOTES_MAX).nullable().optional(),
  })
  .superRefine((v, ctx) => {
    if (v.sourceKind === 'deal' && !v.sourceDealId) {
      ctx.addIssue({ code: 'custom', message: 'sourceDealId is required when sourceKind is deal', path: ['sourceDealId'] });
    }
    if (v.sourceKind === 'deal' && v.sourceOrderId) {
      ctx.addIssue({ code: 'custom', message: 'sourceOrderId is not allowed when sourceKind is deal', path: ['sourceOrderId'] });
    }
    if (v.sourceKind === 'sales_order' && !v.sourceOrderId) {
      ctx.addIssue({ code: 'custom', message: 'sourceOrderId is required when sourceKind is sales_order', path: ['sourceOrderId'] });
    }
  });
export type RetainerCreateInput = z.infer<typeof zRetainerCreate>;

export const zRetainerUpdate = z.strictObject({
  retainerId: zId,
  version: z.number().int().min(1),
  title: z.string().trim().min(1).max(RETAINER_TITLE_MAX).optional(),
  cadence: zRetainerCadence.optional(),
  nextRenewalDate: zLocalDate.optional(),
  leadDays: z.number().int().min(0).max(RETAINER_LEAD_DAYS_MAX).optional(),
  targetPipelineId: zId.nullable().optional(),
  targetStageId: zId.nullable().optional(),
  ownerUserId: zId.nullable().optional(),
  amount: zMoney.optional(),
  notes: z.string().trim().max(RETAINER_NOTES_MAX).nullable().optional(),
});
export type RetainerUpdateInput = z.infer<typeof zRetainerUpdate>;

export const zRetainerPause = z.strictObject({
  retainerId: zId,
  version: z.number().int().min(1),
});
export type RetainerPauseInput = z.infer<typeof zRetainerPause>;

export const zRetainerResume = z.strictObject({
  retainerId: zId,
  version: z.number().int().min(1),
  nextRenewalDate: zLocalDate.optional(),
});
export type RetainerResumeInput = z.infer<typeof zRetainerResume>;

export const zRetainerCancel = z.strictObject({
  retainerId: zId,
  version: z.number().int().min(1),
  reason: z.string().trim().max(RETAINER_CANCEL_REASON_MAX).nullable().optional(),
});
export type RetainerCancelInput = z.infer<typeof zRetainerCancel>;

export const zRetainerRef = z.strictObject({ retainerId: zId });
export type RetainerRef = z.infer<typeof zRetainerRef>;

export const zRetainerOpenCycleInput = z.strictObject({
  retainerId: zId,
  dueDate: zLocalDate.optional(),
  expectedVersion: z.number().int().min(1).optional(),
  skipProposal: z.boolean().optional(),
});
export type RetainerOpenCycleInput = z.infer<typeof zRetainerOpenCycleInput>;

export const zRetainerBySourceQuery = z
  .strictObject({
    sourceKind: zRetainerSourceKind,
    sourceDealId: zId.optional(),
    sourceOrderId: zId.optional(),
  })
  .superRefine((v, ctx) => {
    if (v.sourceKind === 'deal' && !v.sourceDealId) {
      ctx.addIssue({ code: 'custom', message: 'sourceDealId required', path: ['sourceDealId'] });
    }
    if (v.sourceKind === 'sales_order' && !v.sourceOrderId) {
      ctx.addIssue({ code: 'custom', message: 'sourceOrderId required', path: ['sourceOrderId'] });
    }
  });
export type RetainerBySourceQuery = z.infer<typeof zRetainerBySourceQuery>;

export const zRetainerListQuery = z.strictObject({
  status: zRetainerStatus.optional(),
  partyId: zId.optional(),
  sourceOrderIds: z.array(zId).min(1).max(RETAINER_LIST_LIMIT_MAX).optional(),
  upcomingWithinDays: z.number().int().min(1).max(365).optional(),
  limit: z.number().int().min(1).max(RETAINER_LIST_LIMIT_MAX).optional(),
});
export type RetainerListQuery = z.infer<typeof zRetainerListQuery>;

export const zRetainerCycleView = z.object({
  id: zId,
  retainerId: zId,
  cycleNo: z.number().int().min(1),
  renewalDate: zLocalDate,
  renewalDealId: zId,
  renewalDealTitle: z.string().nullable(),
  renewalDealStageName: z.string().nullable(),
  renewalDealStageKind: z.enum(['open', 'won', 'lost']).nullable(),
  proposalId: zId.nullable(),
  proposalStatus: z.string().nullable(),
  quoteId: zId.nullable(),
  quoteNumber: z.string().nullable(),
  quoteStatus: z.string().nullable(),
  status: zRetainerCycleStatus,
  aiOrigin: zRetainerCycleAiOrigin,
  checkinDraft: z.string().nullable(),
  openedAt: z.string(),
  updatedAt: z.string(),
});
export type RetainerCycleView = z.infer<typeof zRetainerCycleView>;

export const zRetainerView = z.object({
  id: zId,
  sourceKind: zRetainerSourceKind,
  sourceDealId: zId.nullable(),
  sourceOrderId: zId.nullable(),
  sourceOrderNumber: z.string().nullable(),
  partyId: zId,
  partyName: z.string(),
  title: z.string(),
  cadence: zRetainerCadence,
  status: zRetainerStatus,
  amount: zMoney,
  currency: z.string(),
  nextRenewalDate: zLocalDate,
  leadDays: z.number().int().min(0).max(RETAINER_LEAD_DAYS_MAX),
  targetPipelineId: zId.nullable(),
  targetPipelineName: z.string().nullable(),
  targetStageId: zId.nullable(),
  targetStageName: z.string().nullable(),
  ownerUserId: zId.nullable(),
  notes: z.string().nullable(),
  cycleCount: z.number().int().min(0),
  pausedAt: z.string().nullable(),
  cancelledAt: z.string().nullable(),
  cancelReason: z.string().nullable(),
  version: z.number().int().min(1),
  createdAt: z.string(),
  updatedAt: z.string(),
  latestCycle: zRetainerCycleView.nullable(),
});
export type RetainerView = z.infer<typeof zRetainerView>;

export const zRetainerDetail = zRetainerView.extend({
  cycles: z.array(zRetainerCycleView),
});
export type RetainerDetail = z.infer<typeof zRetainerDetail>;

export const zRetainerListResult = z.object({
  retainers: z.array(zRetainerView),
  summary: z.object({
    activeCount: z.number().int().min(0),
    pausedCount: z.number().int().min(0),
    upcoming30dCount: z.number().int().min(0),
    pendingProposalCount: z.number().int().min(0),
  }),
});
export type RetainerListResult = z.infer<typeof zRetainerListResult>;

// Stored payload of a worker-raised `crm.retainer.renewal_approve` proposal (#12304, Wave E2).
// Approved by a human owner/admin in Inbox -> runs `crm.quote.save` as that user on `renewalDealId`
// and records the approved check-in draft on the renewal deal's CRM activity log.
export const zCrmRetainerRenewalPayload = z.strictObject({
  retainerId: zId,
  cycleId: zId,
  renewalDealId: zId,
  partyId: zId,
  cadence: zRetainerCadence,
  renewalDate: zLocalDate,
  currency: zBaseCurrency,
  validUntil: zLocalDate,
  lines: z.array(zQuoteLineInput).min(1).max(QUOTE_LINES_MAX),
  checkinDraft: z.string().trim().min(1).max(RETAINER_CHECKIN_DRAFT_MAX),
  aiOrigin: zRetainerCycleAiOrigin,
});
export type CrmRetainerRenewalPayload = z.infer<typeof zCrmRetainerRenewalPayload>;

export const zCrmRetainerRenewalApproveInput = zApprovedCall(zCrmRetainerRenewalPayload);
export type CrmRetainerRenewalApproveInput = z.infer<typeof zCrmRetainerRenewalApproveInput>;
