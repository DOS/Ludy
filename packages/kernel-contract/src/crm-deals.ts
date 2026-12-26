// SPDX-License-Identifier: AGPL-3.0-only
// CRM deals and the pipeline (issue #2225, plan docs/plan/crm.md §4.1 and §4.2, step K1): the org's one pipeline of
// ordered stages and the deals that sit in them. The amount is a decimal string, never a number; a deal's status is its
// stage's kind.
import { z } from 'zod';
import { zCrmCustomFieldImportCells, zCrmCustomFieldRejectedCell } from './crm-custom-fields.ts';
import { zFilterAstShape, zSavedViewSortShape } from './saved-view.ts';
import { zBaseCurrency, zId, zLocalDate } from './schemas.ts';

export const DEAL_STAGE_KINDS = ['open', 'won', 'lost'] as const;
export type DealStageKind = (typeof DEAL_STAGE_KINDS)[number];
// A deal's status is its stage's kind.
export type DealStatus = DealStageKind;

// Multiple sales pipelines per org (plan CRM-2, #11938): up to 5 active pipelines per org, with one default pipeline created lazily for zero-setup OPC use.
export const DEFAULT_PIPELINE_NAME = 'Quy trình bán hàng';
export const PIPELINE_MAX_ACTIVE = 5;
export const PIPELINE_NAME_MAX = 60;
const zPipelineName = z.string().trim().min(1).max(PIPELINE_NAME_MAX);

export interface SalesPipeline {
  id: string;
  name: string;
  isDefault: boolean;
  position: number;
  archivedAt: string | null;
  openDealCount: number;
  stageCount: number;
  createdAt: string;
  updatedAt: string;
}

export const zSalesPipeline = z.object({
  id: zId,
  name: z.string(),
  isDefault: z.boolean(),
  position: z.number().int().min(1),
  archivedAt: z.string().nullable(),
  openDealCount: z.number().int().min(0),
  stageCount: z.number().int().min(0),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export const zPipelineListQuery = z.strictObject({
  includeArchived: z.boolean().optional(),
});
export type PipelineListQuery = z.infer<typeof zPipelineListQuery>;

export const zPipelineCreate = z.strictObject({
  name: zPipelineName,
  copyFromPipelineId: zId.nullable().optional(),
});
export type PipelineCreate = z.infer<typeof zPipelineCreate>;

export const zPipelineUpdate = z
  .strictObject({
    pipelineId: zId,
    name: zPipelineName.optional(),
    position: z.number().int().min(1).max(32767).optional(),
  })
  .refine((v) => v.name !== undefined || v.position !== undefined, { message: 'name or position is required' });
export type PipelineUpdate = z.infer<typeof zPipelineUpdate>;

export const zPipelineArchive = z.strictObject({
  pipelineId: zId,
});
export type PipelineArchive = z.infer<typeof zPipelineArchive>;

export const zStageListQuery = z.strictObject({
  pipelineId: zId.nullable().optional(),
});
export type StageListQuery = z.infer<typeof zStageListQuery>;

export const zPipelineSetupInput = z.strictObject({
  pipelineId: zId.nullable().optional(),
});
export type PipelineSetupInput = z.infer<typeof zPipelineSetupInput>;

// Most stages of the pipeline, the two closing ones included.
export const PIPELINE_STAGE_MAX = 12;
export const DEAL_TITLE_MAX = 200;
export const DEAL_LOST_REASON_MAX = 200;
export const DEAL_PAGE_SIZE = 50;
// The stages a fresh org gets (plan CRM-3): the open ones, then Won and Lost, each with the win probability it counts
// until an owner or admin sets one (#9551).
export const DEFAULT_PIPELINE_STAGES: readonly { name: string; kind: DealStageKind; winProbability: number }[] = [
  { name: 'Mới', kind: 'open', winProbability: 10 },
  { name: 'Đã liên hệ', kind: 'open', winProbability: 25 },
  { name: 'Báo giá', kind: 'open', winProbability: 50 },
  { name: 'Thương lượng', kind: 'open', winProbability: 75 },
  { name: 'Thắng', kind: 'won', winProbability: 100 },
  { name: 'Thua', kind: 'lost', winProbability: 0 },
];
// A stage's win probability, a whole percent (#9551). Owners and admins set it on the open stages; Won is always 100 and Lost 0.
export const STAGE_WIN_PROBABILITY_MAX = 100;
export const zWinProbability = z.number().int().min(0).max(STAGE_WIN_PROBABILITY_MAX);

// An ISO 4217 currency code stored on a deal or sales target (#11193).
export const zDealCurrency = z.string().regex(/^[A-Z]{3}$/, 'ISO 4217 currency code');
// A deal amount with at most two decimals (the column is numeric(20,2)).
export const zDealAmount = z.string().regex(/^\d{1,18}(\.\d{1,2})?$/, 'decimal string, at most two decimals');
// Aggregated sums across multiple deals can exceed 18 integer digits.
export const zDealAggregateAmount = z.string().regex(/^\d{1,30}(\.\d{1,2})?$/, 'decimal string, at most two decimals');
const zTitle = z.string().trim().min(1).max(DEAL_TITLE_MAX);

export interface PipelineStage {
  id: string;
  pipelineId?: string | undefined;
  name: string;
  kind: DealStageKind;
  position: number;
  // A whole percent from 0 to 100: what the weighted forecast counts of the stage's open deals (#9551).
  winProbability: number;
}

// The next step an open deal raises when nobody touched it for a while, or when its expected close has passed (#2381, the
// stale-deal rule of docs/plan/crm.md): a reason code and a day, never a text. A deal shows it as `followUp` while it is open and not
// snoozed.
// quote_unanswered and quote_expiring (#2699) follow up a sent quote of the deal: no answer 5 days after it was sent, or valid for 3 more days or fewer.
export const DEAL_NEXT_STEP_REASONS = ['no_activity', 'past_close', 'quote_unanswered', 'quote_expiring'] as const;
export type DealNextStepReason = (typeof DEAL_NEXT_STEP_REASONS)[number];
// After how many days without a change an open deal is stale: the org's setting, between the two, 14 until set.
export const DEAL_STALE_DAYS_DEFAULT = 14;
export const DEAL_STALE_DAYS_MIN = 7;
export const DEAL_STALE_DAYS_MAX = 60;
// A next step is snoozed for one of these many days.
export const NEXT_STEP_SNOOZE_DAYS = [3, 7, 14] as const;
export type NextStepSnoozeDays = (typeof NEXT_STEP_SNOOZE_DAYS)[number];
// Most next steps one done or snooze action takes: one click and a bulk are the same command, one audit row.
export const NEXT_STEP_BULK_MAX = 20;
export const NEXT_STEP_PAGE_SIZE = 50;
// A sent quote with no answer after this many days, and one valid for this many more days or fewer, raise a next step of their deal (#2699).
export const QUOTE_UNANSWERED_DAYS = 5;
export const QUOTE_EXPIRING_DAYS = 3;

export interface DealFollowUp {
  id: string;
  reason: DealNextStepReason;
  // The day the deal was last changed (no_activity), its expected close (past_close), the day the quote was sent (quote_unanswered) or the quote's last valid day (quote_expiring).
  sinceOn: string;
}

export interface DealPartyDuplicate {
  id: string;
  name: string;
}

export interface Deal {
  id: string;
  partyId: string;
  partyName: string;
  title: string;
  amount: string;
  currency: string;
  pipelineId?: string | undefined;
  pipelineName?: string | undefined;
  stageId: string;
  stageKind: DealStageKind;
  expectedClose: string | null;
  ownerUserId: string | null;
  lostReason: string | null;
  closedAt: string | null;
  version: number;
  // Whether the caller may delete it: owners and admins any deal, a member the ones they made.
  canDelete: boolean;
  // The open next step the stale-deal rule raised for it, while it is not snoozed; null otherwise.
  followUp: DealFollowUp | null;
  // The party this deal's party was marked a duplicate of (CRM-15, #3294): the last party of the chain, the one that is kept; null while the party is not a duplicate.
  partyDuplicateOf: DealPartyDuplicate | null;
  createdAt: string;
  updatedAt: string;
  // 'mcp' when a connected AI app made the deal (under the name of the person who connected it), and whether its title or lost reason may be the app's text: the screen says so (#4149).
  actorOrigin: 'ui' | 'mcp';
  tainted: boolean;
  // Optional referrer contact (#8184): cannot be the deal's own customer; 'mcp' when set by a connected AI app; referralWonAt stamped once on first win.
  referredByPartyId: string | null;
  referredByPartyName: string | null;
  referredByOrigin: 'ui' | 'mcp';
  referralWonAt: string | null;
}

export interface DealPage {
  items: Deal[];
  next: DealCursor | null;
}

// `value` is the last deal's value of the view's sort field as the page was served (null for a deal with no value, text
// otherwise): the next page starts past that value, so a deal edited or deleted meanwhile cannot repeat or skip rows.
export const zDealCursor = z.strictObject({ createdAt: z.iso.datetime({ offset: true }), id: zId, value: z.string().max(400).nullable().optional() });
export type DealCursor = z.infer<typeof zDealCursor>;

export const zDealCreate = z.strictObject({
  partyId: zId,
  title: zTitle,
  amount: zDealAmount,
  // Optional ISO 4217 currency code (#11193); defaults to the org's base_currency.
  currency: zBaseCurrency.optional(),
  expectedClose: zLocalDate.nullable(),
  // Defaults to the member who creates it.
  ownerUserId: zId.nullable().optional(),
  // Optional target pipeline (#11938); defaults to the org's default pipeline when stageId is omitted.
  pipelineId: zId.optional(),
  // Defaults to the first open stage.
  stageId: zId.optional(),
  // Optional referrer contact (#8184); cannot equal partyId.
  referredByPartyId: zId.nullable().optional(),
});
export type DealCreate = z.infer<typeof zDealCreate>;

// System-only auto-open of a first-stage deal from a lead thread (#8175, #12123): idempotent per (org, conversationId).
export const zDealCreateFromLead = z.strictObject({
  conversationId: zId,
  partyId: zId,
  formName: z
    .string()
    .max(300)
    .refine((v) => !v.includes('\u0000'), 'NUL character')
    .nullable()
    .optional(),
  pipelineId: zId.nullable().optional(),
  stageId: zId.nullable().optional(),
  sourceTag: z
    .string()
    .max(80)
    .refine((v) => !v.includes('\u0000'), 'NUL character')
    .nullable()
    .optional(),
});
export type DealCreateFromLead = z.infer<typeof zDealCreateFromLead>;

export const zDealUpdate = z.strictObject({
  dealId: zId,
  // The version the editor read: someone else's save in between refuses the edit.
  version: z.number().int().min(1),
  partyId: zId,
  title: zTitle,
  amount: zDealAmount,
  expectedClose: zLocalDate.nullable(),
  ownerUserId: zId.nullable(),
  // Optional referrer contact (#8184): omit to keep existing value, null to clear, UUID to set.
  referredByPartyId: zId.nullable().optional(),
});
export type DealUpdate = z.infer<typeof zDealUpdate>;

// The edit a connected AI app may make to a deal (#6624, #8184, epic #3857):
// - On an open deal this grant created: title, amount, expectedClose, and referredByPartyId (set, change, or clear).
// - On any open deal whose referrer is currently empty: fill referredByPartyId only (never overwrites an existing referrer or touches closed deals).
// Never the customer, the owner or the stage (a stage change stays on the move).
export const zMcpDealUpdate = z
  .strictObject({
    dealId: zId,
    // The version the app read: a save by someone else in between refuses the edit.
    version: z.number().int().min(1),
    title: zTitle.optional(),
    amount: zDealAmount.optional(),
    expectedClose: zLocalDate.nullable().optional(),
    referredByPartyId: zId.nullable().optional(),
  })
  .refine((v) => v.title !== undefined || v.amount !== undefined || v.expectedClose !== undefined || v.referredByPartyId !== undefined, {
    message: 'name at least one of title, amount, expectedClose and referredByPartyId',
  });
export type McpDealUpdate = z.infer<typeof zMcpDealUpdate>;

// Moves a deal to a stage and a place in it: after `afterDealId`, before `beforeDealId`, or at the end of the stage when
// neither is named. Won and Lost close the deal; a reason may go with Lost.
export const zDealMove = z
  .strictObject({
    dealId: zId,
    version: z.number().int().min(1),
    stageId: zId,
    beforeDealId: zId.nullable().optional(),
    afterDealId: zId.nullable().optional(),
    lostReason: z.string().trim().max(DEAL_LOST_REASON_MAX).nullable().optional(),
  })
  .refine((v) => !(v.beforeDealId && v.afterDealId), { message: 'name at most one of beforeDealId and afterDealId' });
export type DealMove = z.infer<typeof zDealMove>;

export const zDealRef = z.strictObject({ dealId: zId });
export const zDealDelete = z.strictObject({ dealId: zId, version: z.number().int().min(1) });
export type DealDelete = z.infer<typeof zDealDelete>;
export const zDealDeleted = z.object({ dealId: zId, deleted: z.literal(true) });

export const zDealListQuery = z.strictObject({
  pipelineId: zId.nullable().optional(),
  stageId: zId.optional(),
  partyId: zId.optional(),
  status: z.enum(DEAL_STAGE_KINDS).optional(),
  ownerUserId: zId.optional(),
  cursor: zDealCursor.nullable().optional(),
  limit: z.number().int().min(1).max(DEAL_PAGE_SIZE).optional(),
  // A saved view's filter and sort (K3, #2227): a Filter AST of the `crm.deal` scope and one sort, checked against the
  // registry (422 otherwise) and ANDed with the filters above. With a filter or a sort the list pages by `after`, the last
  // deal shown (the `next` of the previous page: its id and sort value); without them `cursor` pages the newest-first list
  // as before.
  filters: zFilterAstShape.optional(),
  sort: zSavedViewSortShape.nullable().optional(),
  after: z.strictObject({ id: zId, value: z.string().max(400).nullable() }).optional(),
});
export type DealListQuery = z.infer<typeof zDealListQuery>;

export const zPartyDealsQuery = z.strictObject({ partyId: zId });

// A search over the org's parties for the deal form's picker: by name or tax code, a few at a time. The full contacts
// list with search without Vietnamese marks comes with step K4.
export const PARTY_SEARCH_LIMIT = 20;
export const zPartySearchQuery = z.strictObject({ q: z.string().trim().max(100), limit: z.number().int().min(1).max(PARTY_SEARCH_LIMIT).optional() });
export const zPartyChoice = z.object({ id: zId, name: z.string(), kind: z.enum(['organization', 'person']), taxCode: z.string().nullable() });
export type PartyChoice = z.infer<typeof zPartyChoice>;

export const zPipelineStage = z.object({ id: zId, pipelineId: zId.optional(), name: z.string(), kind: z.enum(DEAL_STAGE_KINDS), position: z.number().int(), winProbability: zWinProbability });
export const zDeal = z.object({
  id: zId,
  partyId: zId,
  partyName: z.string(),
  title: z.string(),
  amount: zDealAmount,
  currency: zDealCurrency,
  pipelineId: zId.optional(),
  pipelineName: z.string().optional(),
  stageId: zId,
  stageKind: z.enum(DEAL_STAGE_KINDS),
  expectedClose: z.string().nullable(),
  ownerUserId: zId.nullable(),
  lostReason: z.string().nullable(),
  closedAt: z.string().nullable(),
  version: z.number().int(),
  canDelete: z.boolean(),
  followUp: z.object({ id: zId, reason: z.enum(DEAL_NEXT_STEP_REASONS), sinceOn: z.string() }).nullable(),
  partyDuplicateOf: z.object({ id: zId, name: z.string() }).nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
  actorOrigin: z.enum(['ui', 'mcp']),
  tainted: z.boolean(),
  referredByPartyId: zId.nullable(),
  referredByPartyName: z.string().nullable(),
  referredByOrigin: z.enum(['ui', 'mcp']),
  referralWonAt: z.string().nullable(),
});
export const zDealPage = z.object({ items: z.array(zDeal), next: zDealCursor.nullable() });

// The pipeline's stages, edited by owners and admins (#2226, docs/plan/crm.md step K2). Every command answers the
// stages as they are afterwards.
export const PIPELINE_STAGE_NAME_MAX = 40;
const zStageName = z.string().trim().min(1).max(PIPELINE_STAGE_NAME_MAX);
export const zStageAdd = z.strictObject({ pipelineId: zId.optional(), name: zStageName });
export const zStageRename = z.strictObject({ stageId: zId, name: zStageName });
// Every open stage once, in the order wanted; Won and Lost stay last.
export const zStageReorder = z.strictObject({ pipelineId: zId.optional(), stageIds: z.array(zId).min(1).max(PIPELINE_STAGE_MAX) });
export const zStageRemove = z.strictObject({ stageId: zId });
// An open stage's win probability (#9551); Won and Lost keep 100 and 0.
export const zStageSetProbability = z.strictObject({ stageId: zId, winProbability: zWinProbability });

// The board (#2226): a column per stage in order, with how many deals the stage holds and what they add up to. An open
// stage lists every deal in it (up to BOARD_CARD_LIMIT); Won and Lost list the deals closed in the last
// BOARD_CLOSED_DAYS days, the totals counting the same ones.
export const BOARD_CARD_LIMIT = 200;
export const BOARD_CLOSED_DAYS = 30;
export interface BoardColumn {
  stage: PipelineStage;
  count: number;
  // The sum of amounts in the board's base currency, a decimal string (never mixing currencies).
  total: string;
  cards: Deal[];
  // More deals than the cards shown: the list view shows them all.
  truncated: boolean;
  // Count of deals in this stage denominated in a currency other than the board's base currency (#11193).
  otherCurrencyCount?: number | undefined;
}
export interface Board {
  // Active pipeline shown on the board (#11938); optional for backwards compatibility with legacy fixtures.
  pipelineId?: string | undefined;
  // Org base currency used for column totals (#11193); optional for backwards compatibility with legacy fixtures.
  currency?: string | undefined;
  columns: BoardColumn[];
  // Total count and distinct ISO codes of deals on the board outside `currency` (excluded from column sums).
  otherCurrencyCount?: number | undefined;
  otherCurrencies?: string[] | undefined;
}
export const zBoardColumn = z.object({
  stage: zPipelineStage,
  count: z.number().int(),
  total: zDealAggregateAmount,
  cards: z.array(zDeal),
  truncated: z.boolean(),
  otherCurrencyCount: z.number().int().min(0).optional(),
});
export const zBoard = z.object({
  pipelineId: zId.optional(),
  currency: zDealCurrency.optional(),
  columns: z.array(zBoardColumn),
  otherCurrencyCount: z.number().int().min(0).optional(),
  otherCurrencies: z.array(zDealCurrency).optional(),
});
// The board of a saved view (K3, #2227): the same Filter AST of the `crm.deal` scope as the list takes, so one view shows the
// same deals as cards and as rows. The counts and totals of each column are over the deals the filter leaves.
export const zBoardQuery = z.strictObject({ pipelineId: zId.nullable().optional(), filters: zFilterAstShape.optional() });

// The "Việc tiếp theo" list (#2381): the open next steps that are not snoozed, the longest quiet first. `mine` is the caller's own and,
// for an owner or admin, those of deals nobody owns; `all` is everyone's.
export const NEXT_STEP_SCOPES = ['mine', 'all'] as const;
export interface NextStep {
  id: string;
  dealId: string;
  dealTitle: string;
  partyId: string;
  partyName: string;
  amount: string;
  currency: string;
  stageName: string;
  expectedClose: string | null;
  // Who it is for: the deal's owner when it was raised; null for an unowned deal, which owners and admins read as theirs.
  assigneeUserId: string | null;
  reason: DealNextStepReason;
  sinceOn: string;
  raisedAt: string;
}
export interface NextStepCursor {
  sinceOn: string;
  id: string;
}
export interface NextStepPage {
  items: NextStep[];
  next: NextStepCursor | null;
  // How many open, unsnoozed next steps there are in each scope, whatever page this is.
  counts: { mine: number; all: number };
}
export const zNextStepCursor = z.strictObject({ sinceOn: zLocalDate, id: zId });
export const zNextStepListQuery = z.strictObject({
  scope: z.enum(NEXT_STEP_SCOPES).optional(),
  cursor: zNextStepCursor.nullable().optional(),
  limit: z.number().int().min(1).max(NEXT_STEP_PAGE_SIZE).optional(),
  // Only the steps of the deals of this contact (the conversation's contact panel offers the follow-up draft of each, #3101).
  partyId: zId.optional(),
});
export type NextStepListQuery = z.infer<typeof zNextStepListQuery>;
export const zNextStep = z.object({
  id: zId,
  dealId: zId,
  dealTitle: z.string(),
  partyId: zId,
  partyName: z.string(),
  amount: zDealAmount,
  currency: zDealCurrency,
  stageName: z.string(),
  expectedClose: z.string().nullable(),
  assigneeUserId: zId.nullable(),
  reason: z.enum(DEAL_NEXT_STEP_REASONS),
  sinceOn: z.string(),
  raisedAt: z.string(),
});
export const zNextStepPage = z.object({
  items: z.array(zNextStep),
  next: zNextStepCursor.nullable(),
  counts: z.object({ mine: z.number().int(), all: z.number().int() }),
});
const zNextStepIds = z.array(zId).min(1).max(NEXT_STEP_BULK_MAX).refine((ids) => new Set(ids).size === ids.length, { message: 'each next step once' });
// Marks next steps done, or snoozes them for 3, 7 or 14 days; one next step or up to NEXT_STEP_BULK_MAX. Both answer the ids they changed and the ones
// they left alone (already resolved, or gone with their deal), so a second click on the same row is not an error.
export const zNextStepDone = z.strictObject({ nextStepIds: zNextStepIds });
export const zNextStepSnooze = z.strictObject({ nextStepIds: zNextStepIds, days: z.union([z.literal(3), z.literal(7), z.literal(14)]) });
export const zNextStepChanged = z.object({ changed: z.array(zId), skipped: z.array(zId) });
export type NextStepChanged = z.infer<typeof zNextStepChanged>;

// The org's setting of the stale-deal rule: after how many days without a change an open deal raises a next step.
export const zDealSetting = z.object({ staleDays: z.number().int().min(DEAL_STALE_DAYS_MIN).max(DEAL_STALE_DAYS_MAX), isDefault: z.boolean() });
export type DealSetting = z.infer<typeof zDealSetting>;
export const zDealSettingSet = z.strictObject({ staleDays: z.number().int().min(DEAL_STALE_DAYS_MIN).max(DEAL_STALE_DAYS_MAX) });

// Pipeline conversion funnel and lost-reason analytics (#9084, #11193, plan docs/plan/crm.md section 6):
// All counts/conversion rates/cycle days and decimal-string base-currency amounts are computed in SQL/decimal.js; the app never adds numbers.
export const DEAL_ANALYTICS_DAYS = [30, 90, 365] as const;
export type DealAnalyticsDays = (typeof DEAL_ANALYTICS_DAYS)[number];
export const DEAL_LOST_REASON_CATEGORIES = ['price', 'competitor', 'timing', 'budget', 'no_response', 'fit', 'unspecified', 'other'] as const;
export type DealLostReasonCategory = (typeof DEAL_LOST_REASON_CATEGORIES)[number];
export const PIPELINE_INSIGHTS_AI_STATES = ['ok', 'off', 'paused', 'budget', 'busy', 'empty', 'failed', 'refused'] as const;
export type PipelineInsightsAiState = (typeof PIPELINE_INSIGHTS_AI_STATES)[number];

export const zDealAnalyticsQuery = z.strictObject({
  days: z.union([z.literal(30), z.literal(90), z.literal(365), z.null()]).optional(),
  pipelineId: zId.nullable().optional(),
});
export type DealAnalyticsQuery = z.infer<typeof zDealAnalyticsQuery>;

export const zDealFunnelStage = z.strictObject({
  stageId: zId,
  pipelineId: zId.optional(),
  pipelineName: z.string().optional(),
  name: z.string(),
  kind: z.enum(DEAL_STAGE_KINDS),
  position: z.number().int(),
  currentCount: z.number().int(),
  currentAmount: zDealAggregateAmount,
  reachedCount: z.number().int(),
  reachedAmount: zDealAggregateAmount,
  conversionFromPrevPct: z.number().nullable(),
  conversionFromTopPct: z.number().nullable(),
});
export type DealFunnelStage = z.infer<typeof zDealFunnelStage>;

export const zDealLostReasonSummary = z.strictObject({
  reason: z.string().nullable(),
  category: z.enum(DEAL_LOST_REASON_CATEGORIES),
  count: z.number().int(),
  amount: zDealAggregateAmount,
  sharePct: z.number(),
});
export type DealLostReasonSummary = z.infer<typeof zDealLostReasonSummary>;

export const zDealAnalytics = z.strictObject({
  days: z.number().int().nullable(),
  pipelineId: zId.nullable().optional(),
  currency: zDealCurrency.optional(),
  otherCurrencyCount: z.number().int().min(0).optional(),
  otherCurrencies: z.array(zDealCurrency).optional(),
  totalDeals: z.number().int(),
  totalAmount: zDealAggregateAmount,
  openCount: z.number().int(),
  openAmount: zDealAggregateAmount,
  wonCount: z.number().int(),
  wonAmount: zDealAggregateAmount,
  lostCount: z.number().int(),
  lostAmount: zDealAggregateAmount,
  winRatePct: z.number().nullable(),
  avgCycleDays: z.number().nullable(),
  funnel: z.array(zDealFunnelStage),
  lostReasons: z.array(zDealLostReasonSummary),
});
export type DealAnalytics = z.infer<typeof zDealAnalytics>;

export const zPipelineInsightsResult = z.strictObject({
  ai: z.enum(PIPELINE_INSIGHTS_AI_STATES),
  days: z.number().int().nullable(),
  summary: z.string().nullable(),
  takeaways: z.array(z.string()),
  tainted: z.literal(true),
});
export type PipelineInsightsResult = z.infer<typeof zPipelineInsightsResult>;

// Dedicated Deals Analytics and weighted revenue forecast (#11029):
// Computes open pipeline by stage, weighted monthly forecast (overdue, current + next 5 months, optional later, unscheduled),
// and per-owner open/won/lost performance using SQL NUMERIC aggregates and decimal.js (never JS floats for money).
export const DEAL_FORECAST_MONTHS = 6;
export const DEAL_FORECAST_BUCKET_KINDS = ['overdue', 'month', 'later', 'unscheduled'] as const;
export type DealForecastBucketKind = (typeof DEAL_FORECAST_BUCKET_KINDS)[number];

export const zDealForecastQuery = z.strictObject({
  days: z.union([z.literal(30), z.literal(90), z.literal(365), z.null()]).optional(),
  ownerUserId: zId.nullable().optional(),
  pipelineId: zId.nullable().optional(),
});
export type DealForecastQuery = z.infer<typeof zDealForecastQuery>;

export const zDealForecastStage = z.strictObject({
  stageId: zId,
  pipelineId: zId.optional(),
  pipelineName: z.string().optional(),
  name: z.string(),
  position: z.number().int(),
  winProbability: zWinProbability,
  count: z.number().int().min(0),
  rawValue: zDealAggregateAmount,
  weightedValue: zDealAggregateAmount,
});
export type DealForecastStage = z.infer<typeof zDealForecastStage>;

export const zDealForecastMonthBucket = z.strictObject({
  key: z.string().min(1).max(32),
  kind: z.enum(DEAL_FORECAST_BUCKET_KINDS),
  month: z
    .string()
    .regex(/^\d{4}-\d{2}$/)
    .nullable(),
  count: z.number().int().min(0),
  rawValue: zDealAggregateAmount,
  weightedValue: zDealAggregateAmount,
});
export type DealForecastMonthBucket = z.infer<typeof zDealForecastMonthBucket>;

export const zDealForecastOwnerRow = z.strictObject({
  ownerUserId: zId.nullable(),
  ownerName: z.string().nullable(),
  openCount: z.number().int().min(0),
  openValue: zDealAggregateAmount,
  weightedForecast: zDealAggregateAmount,
  wonCount: z.number().int().min(0),
  wonValue: zDealAggregateAmount,
  lostCount: z.number().int().min(0),
  lostValue: zDealAggregateAmount,
  winRatePct: z.number().nullable(),
});
export type DealForecastOwnerRow = z.infer<typeof zDealForecastOwnerRow>;

export const zDealForecastTotals = z.strictObject({
  openCount: z.number().int().min(0),
  openValue: zDealAggregateAmount,
  weightedOpenValue: zDealAggregateAmount,
  overdueCount: z.number().int().min(0),
  overdueValue: zDealAggregateAmount,
  wonCount: z.number().int().min(0),
  wonValue: zDealAggregateAmount,
  lostCount: z.number().int().min(0),
  lostValue: zDealAggregateAmount,
  winRatePct: z.number().nullable(),
  avgOpenDealSize: zDealAggregateAmount,
});
export type DealForecastTotals = z.infer<typeof zDealForecastTotals>;

export const zDealForecast = z.strictObject({
  days: z.number().int().nullable(),
  ownerUserId: zId.nullable(),
  pipelineId: zId.nullable().optional(),
  asOfDate: zLocalDate,
  currency: zDealCurrency,
  otherCurrencyCount: z.number().int().min(0).optional(),
  otherCurrencies: z.array(zDealCurrency).optional(),
  pipelineByStage: z.array(zDealForecastStage),
  forecastByMonth: z.array(zDealForecastMonthBucket),
  ownerBreakdown: z.array(zDealForecastOwnerRow),
  totals: zDealForecastTotals,
});
export type DealForecast = z.infer<typeof zDealForecast>;

// Deals CSV import (#10560): batch import of up to 200 deals in one transaction with optional missing-party creation and
// duplicate skipping. Per-row validation errors are returned in `rows` so valid rows still commit cleanly.
export const DEAL_IMPORT_MAX_ROWS = 200;
export const DEAL_IMPORT_MAX_BYTES = 1 * 1024 * 1024;
export const DEAL_IMPORT_ERROR_CODES = [
  'INVALID_TITLE',
  'INVALID_AMOUNT',
  'INVALID_CLOSE_DATE',
  'MISSING_CUSTOMER',
  'INVALID_COMPANY',
  'INVALID_CONTACT',
  'PARTY_NOT_FOUND',
  'AMBIGUOUS_PARTY',
  'DUPLICATE_DEAL',
] as const;
export type DealImportErrorCode = (typeof DEAL_IMPORT_ERROR_CODES)[number];

export const DEAL_IMPORT_ROW_STATUSES = ['created', 'skipped_duplicate', 'error'] as const;
export type DealImportRowStatus = (typeof DEAL_IMPORT_ROW_STATUSES)[number];

const zDealImportCell = (max: number) =>
  z
    .string()
    .max(max)
    .refine((v) => !v.includes('\u0000'), 'NUL character');

export const zDealImportRowInput = z.strictObject({
  rowNo: z.number().int().min(1).max(10_000),
  title: zDealImportCell(400),
  stageName: zDealImportCell(120).nullable().optional(),
  amount: zDealImportCell(64).nullable().optional(),
  expectedClose: zDealImportCell(40).nullable().optional(),
  companyName: zDealImportCell(400).nullable().optional(),
  contactName: zDealImportCell(400).nullable().optional(),
  contactEmail: zDealImportCell(320).nullable().optional(),
  contactPhone: zDealImportCell(60).nullable().optional(),
  ownerName: zDealImportCell(320).nullable().optional(),
  customFields: zCrmCustomFieldImportCells.optional(),
});
export type DealImportRowInput = z.infer<typeof zDealImportRowInput>;

export const zDealImportCsvInput = z.strictObject({
  pipelineId: zId.optional(),
  rows: z.array(zDealImportRowInput).min(1).max(DEAL_IMPORT_MAX_ROWS),
  createMissingParties: z.boolean().default(true),
  skipDuplicates: z.boolean().default(true),
});
export type DealImportCsvInput = z.infer<typeof zDealImportCsvInput>;

export const zDealImportRowResult = z.strictObject({
  rowNo: z.number().int().min(1),
  status: z.enum(DEAL_IMPORT_ROW_STATUSES),
  dealId: zId.nullable(),
  partyId: zId.nullable(),
  stageId: zId.nullable(),
  stageFallback: z.boolean(),
  errorCode: z.enum(DEAL_IMPORT_ERROR_CODES).nullable(),
});
export type DealImportRowResult = z.infer<typeof zDealImportRowResult>;

export const zDealImportCsvResult = z.strictObject({
  totalRows: z.number().int().min(0),
  createdDeals: z.number().int().min(0),
  createdCompanies: z.number().int().min(0),
  createdContacts: z.number().int().min(0),
  linkedContacts: z.number().int().min(0),
  skippedRows: z.number().int().min(0),
  duplicateRows: z.number().int().min(0),
  errorRows: z.number().int().min(0),
  rows: z.array(zDealImportRowResult),
  customFieldRejects: z.array(zCrmCustomFieldRejectedCell).optional(),
});
export type DealImportCsvResult = z.infer<typeof zDealImportCsvResult>;

// Bounded multi-select bulk updates on Deals List View (#11030): up to DEAL_BULK_MAX deals in one transaction.
export const DEAL_BULK_MAX = 50;

const zDealBulkIds = z.array(zId).min(1).max(DEAL_BULK_MAX);
const zBulkLostReason = z
  .string()
  .trim()
  .max(DEAL_LOST_REASON_MAX)
  .refine((v) => !v.includes('\u0000'), 'NUL character')
  .nullable()
  .optional();

export const zDealBulkMoveStage = z.strictObject({
  action: z.literal('move_stage'),
  dealIds: zDealBulkIds,
  stageId: zId,
  lostReason: zBulkLostReason,
});

export const zDealBulkReassignOwner = z.strictObject({
  action: z.literal('reassign_owner'),
  dealIds: zDealBulkIds,
  ownerUserId: zId.nullable(),
});

export const zDealBulkSetCloseDate = z.strictObject({
  action: z.literal('set_close_date'),
  dealIds: zDealBulkIds,
  expectedClose: zLocalDate.nullable(),
});

export const zDealBulkUpdate = z.discriminatedUnion('action', [
  zDealBulkMoveStage,
  zDealBulkReassignOwner,
  zDealBulkSetCloseDate,
]);
export type DealBulkUpdate = z.infer<typeof zDealBulkUpdate>;

export const zDealBulkUpdateResult = z.strictObject({
  updatedIds: z.array(zId),
  skippedIds: z.array(zId),
});
export type DealBulkUpdateResult = z.infer<typeof zDealBulkUpdateResult>;
