// SPDX-License-Identifier: AGPL-3.0-only
// Core Ludy Flows engine: action registry, flow CRUD/queries, proposal bridge,
// and deterministic R0/R1 dispatch with live actor/entity/confidentiality guards,
// loop detection, crash-safe lease resumption, rate caps, and circuit breaker
// (#13408, Refs #13365, docs/plan/ludy-flows.md §§2, 3, 4, 5.3, 6).
import { createHash } from 'node:crypto';
import { sql, type Transaction } from 'kysely';
import { z } from 'zod';
import type { Database, MemberRole } from '@ludy/db';
import { Decimal, computeLineTotals, money, reducedRateApplies, type DecimalValue } from '@ludy/l10n-vn';
import {
  ADS_CAMPAIGN_LAUNCH_KIND,
  COWORKER_BY_MODULE,
  CURRENCY_MINOR_UNITS,
  EINVOICE_ISSUE_KIND,
  FLOW_LIMITS,
  FLOW_PROPOSAL_ACTIONS,
  FLOW_SCHEDULE_TRIGGER_EVENTS,
  HR_APPROVAL_REQUEST_KINDS,
  JOURNAL_VOUCHER_KIND,
  MARKETPLACE_PAYOUT_COMMAND,
  PAYMENT_REMINDER_SUBJECT_MAX,
  PAYMENT_REMINDER_TEXT_MAX,
  PAYROLL_PAYMENT_COMMAND,
  SIGN_FLOW_ALLOWED_SOURCE_KINDS,
  SIGN_FLOW_DRAFT_COMMAND,
  SIGN_FLOW_DRAFT_PROPOSAL_KIND,
  SIGN_FLOW_PROPOSE_DRAFT_COMMAND,
  STOCK_EXPIRY_WARN_DAYS_MAX,
  STOCK_LEAD_DAYS_MAX,
  SUPPLIER_PAYMENT_SETTLE_COMMAND,
  VIETNAM_TIME_ZONE,
  VOUCHER_COMMAND,
  VOUCHER_KIND,
  addCalendarDays,
  daysInCalendarMonth,
  fxRevalKey,
  hasNamePlaceholder,
  localDateInTimeZone,
  mandatoryOnboardingDocumentKindsForPack,
  pgJsonbByteLength,
  resolveOrgTimezone,
  validateFlowTriggerConfig,
  zAdsCampaignLaunchPayload,
  zCashVoucherRequest,
  zEInvoiceDraftSave,
  zEInvoiceIssuePayload,
  zFlowConditions,
  zFlowCreateInput,
  zFlowDispatchInput,
  zFlowDryRunInput,
  zFlowIdInput,
  zFlowInstallTemplateInput,
  zFlowListInput,
  zFlowPauseInput,
  zFlowRunsListInput,
  zFlowSteps,
  zFlowTemplatesListInput,
  zFlowUpdateInput,
  zId,
  zPaymentReminderSend,
  zSignFlowProposeDraftPayload,
  type CoworkerKey,
  type DepreciationPreflightReport,
  type FlowAiAction,
  type FlowAiUnavailableMode,
  type FlowAllowedAction,
  type FlowConditions,
  type FlowDryRunResult,
  type FlowProposalAction,
  type FlowRisk,
  type FlowRunStatus,
  type FlowRunView,
  type FlowScheduleTriggerEvent,
  type FlowStatus,
  type FlowStep,
  type FlowStepExecutionMode,
  type FlowStepKind,
  type FlowStepRunView,
  type FlowStepStatus,
  type FlowTemplateView,
  type FlowTriggerEvent,
  type FlowTriggerType,
  type FlowView,
  type FxRevaluation,
  type HrFlowLifecycleCandidate,
  type HrFlowOverdueJourneyCandidate,
  type HrFlowOvertimeCapWarning,
  type HrFlowShiftStaffingGap,
  type HrFlowLeaveCarryoverExpiring,
  type HrFlowComplianceDocExpiring,
} from '@ludy/kernel-contract';
import {
  DomainError,
  defineCommand,
  defineQuery,
  type CommandContext,
  type CommandDef,
  type Lookup,
  type QueryContext,
  type QueryDef,
} from '@ludy/kernel-runtime';
import { acquireAdvisoryXactLock, advisoryLockKey } from './advisory-lock.ts';
import { actorRef, addAuthor, eligibleApprovers, hasApprovalPolicy } from './approval.ts';
import {
  actorHasEntityAccess,
  assertAutomationActor,
  loadAutomationActorContext,
  type AutomationActorContext,
} from './automation-flow-actor.ts';
import {
  evaluateFlowConditions,
  interpolateFlowTemplate,
  validateConditionFields as validateDslConditionFields,
  type FlowSnapshotContext,
} from './automation-flow-dsl.ts';
import {
  FLOW_STARTER_TEMPLATE_BY_KEY,
  FLOW_STARTER_TEMPLATES,
  type FlowTemplateDefaults,
} from './automation-flow-templates.ts';
import {
  ADVANCE_OVERDUE_BUCKET_KEYS,
  BANK_BALANCE_DRIFT_BUCKET_KEYS,
  FLOW_TRIGGER_SPECS,
  FX_REVALUATION_DESTINATIONS,
  MONTH_END_WINDOW_KEYS,
  PAYABLE_OVERDUE_BUCKET_KEYS,
  SIGN_ATTENTION_REASONS,
  SIGN_STUCK_VIEWED_HOURS,
  SIGN_STUCK_VIEWED_MS,
  TAX_DEADLINE_BUCKET_KEYS,
  evaluateMonthEndWindow,
  formatAdvanceOverdueBucketLabel,
  formatBankBalanceDriftBucketLabel,
  formatBankBalanceLikelyCauseLabel,
  formatFxRevaluationDestinationLabel,
  formatMonthEndWindowLabel,
  formatPayableOverdueBucketLabel,
  formatStockLowBucketLabel,
  formatTaxDeadlineBucketLabel,
  monthEndPeriodBounds,
  normalizeSignAttentionReason,
  normalizeTriggerEvent,
  STOCK_LOW_BUCKET_KEYS,
  type AdvanceOverdueBucketKey,
  type BankBalanceDriftBucketKey,
  type FxRevaluationDestination,
  type MonthEndWindowKey,
  type NormalizedTriggerRef,
  type PayableOverdueBucketKey,
  type SignAttentionReason,
  type StockLowBucketKey,
  type TaxDeadlineBucketKey,
} from './automation-flow-triggers.ts';
import { PAID_COWORKER_KEYS } from './coworker-chat.ts';
import { notifyMembers, ownersAndAdmins } from './notifications.ts';
import { offAppsOf } from './org-apps.ts';

const ALL_ROLES: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
const ADMIN_ROLES: readonly MemberRole[] = ['owner', 'admin'];

const RISK_ORDER: Readonly<Record<FlowRisk, number>> = {
  R0: 0,
  R1: 1,
  R2: 2,
  R3: 3,
};

const TERMINAL_RUN_STATUSES: ReadonlySet<string> = new Set([
  'succeeded',
  'partial',
  'waiting_approval',
  'skipped',
  'failed',
  'blocked',
]);

const TERMINAL_STEP_STATUSES: ReadonlySet<string> = new Set([
  'succeeded',
  'waiting_approval',
  'skipped',
  'failed',
  'refused',
]);

export interface FlowActionMeta {
  readonly module: string;
  readonly risk: FlowRisk;
  readonly mode: 'auto' | 'proposal' | 'ai';
  readonly proposalKind?: string;
}

export const FLOW_ACTION_REGISTRY: Readonly<Record<FlowAllowedAction, FlowActionMeta>> = {
  // Auto-run R0/R1 internal actions (access: 'system', live actingUserId authorization)
  'projects.flow.create_project_from_template': { module: 'projects', risk: 'R1', mode: 'auto' },
  'projects.flow.create_task': { module: 'projects', risk: 'R1', mode: 'auto' },
  'kernel.flow.create_task': { module: 'kernel', risk: 'R1', mode: 'auto' },
  'crm.flow.move_deal': { module: 'crm', risk: 'R1', mode: 'auto' },
  'kernel.flow.assign_conversation': { module: 'crm', risk: 'R1', mode: 'auto' },
  'kernel.flow.add_conversation_note': { module: 'crm', risk: 'R1', mode: 'auto' },
  'kernel.calendar.leave_block_add': { module: 'kernel', risk: 'R1', mode: 'auto' },
  'messenger.message.system_post': { module: 'messenger', risk: 'R1', mode: 'auto' },
  'kernel.notification.dispatch': { module: 'kernel', risk: 'R1', mode: 'auto' },

  // Proposal-only actions (ALL R2/R3 and external/financial/legal actions; NEVER auto-executed)
  'finance.voucher.record': { module: 'finance', risk: 'R3', mode: 'proposal', proposalKind: VOUCHER_KIND },
  'finance.einvoice.issue': { module: 'finance', risk: 'R3', mode: 'proposal', proposalKind: EINVOICE_ISSUE_KIND },
  'finance.einvoice_draft.create_approved': {
    module: 'finance',
    risk: 'R2',
    mode: 'proposal',
    proposalKind: 'finance.einvoice_draft_create',
  },
  'finance.payment_reminder.send_approved': {
    module: 'finance',
    risk: 'R2',
    mode: 'proposal',
    proposalKind: 'finance.payment_reminder_send',
  },
  'kernel.conversation.reply_approved': {
    module: 'crm',
    risk: 'R2',
    mode: 'proposal',
    proposalKind: 'kernel.conversation_reply',
  },
  'crm.quote.send_approved': { module: 'crm', risk: 'R2', mode: 'proposal', proposalKind: 'crm.quote_send' },
  'crm.booking.zns_remind_approved': {
    module: 'crm',
    risk: 'R2',
    mode: 'proposal',
    proposalKind: 'crm.booking_zns_remind',
  },
  'crm.order.zns_notify_approved': {
    module: 'crm',
    risk: 'R2',
    mode: 'proposal',
    proposalKind: 'crm.order_zns_notify',
  },
  'ads.campaign.launch': { module: 'ads', risk: 'R3', mode: 'proposal', proposalKind: ADS_CAMPAIGN_LAUNCH_KIND },
  'email.campaign.schedule_approved': {
    module: 'email',
    risk: 'R2',
    mode: 'proposal',
    proposalKind: 'email.campaign_schedule',
  },
  [SIGN_FLOW_DRAFT_COMMAND]: {
    module: 'sign',
    risk: 'R2',
    mode: 'proposal',
    proposalKind: SIGN_FLOW_DRAFT_PROPOSAL_KIND,
  },

  // Metered zero-tool AI steps (Slice 2 worker; deterministic fallback in Slice 1b)
  'ai.classify': { module: 'kernel', risk: 'R0', mode: 'ai' },
  'ai.extract': { module: 'kernel', risk: 'R0', mode: 'ai' },
  'ai.summarize': { module: 'kernel', risk: 'R0', mode: 'ai' },
  'ai.draft': { module: 'kernel', risk: 'R0', mode: 'ai' },
};

const PROPOSAL_ACTION_SET: ReadonlySet<string> = new Set(FLOW_PROPOSAL_ACTIONS);
const FLOW_HR_APPROVAL_REQUEST_KINDS: ReadonlySet<string> = new Set(HR_APPROVAL_REQUEST_KINDS);

function toIso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : value;
}

function toIsoNullable(value: Date | string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  return value instanceof Date ? value.toISOString() : value;
}

function asRecord(value: unknown): Record<string, unknown> {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return {};
}

function isUuid(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)
  );
}

const FLOW_TARGET_TOKEN_RE =
  /^\{\{\s*(trigger\.[a-zA-Z0-9_]+(?:\.[a-zA-Z0-9_]+)*|steps\.[a-zA-Z0-9_-]+\.[a-zA-Z0-9_]+(?:\.[a-zA-Z0-9_]+)*)\s*\}\}$/;

function hasValidFlowTargetId(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  return isUuid(value) || FLOW_TARGET_TOKEN_RE.test(value);
}

interface MissingFlowTarget {
  readonly stepId: string;
  readonly actionType: FlowAllowedAction;
  readonly field: 'channelId' | 'projectId' | 'stageId' | 'assigneeUserId';
}

function findMissingFlowStepTargets(steps: readonly FlowStep[]): MissingFlowTarget[] {
  const missing: MissingFlowTarget[] = [];
  for (const step of steps) {
    if (step.actionType === 'messenger.message.system_post' && !hasValidFlowTargetId(step.config.channelId)) {
      missing.push({ stepId: step.id, actionType: step.actionType, field: 'channelId' });
    } else if (step.actionType === 'projects.flow.create_task' && !hasValidFlowTargetId(step.config.projectId)) {
      missing.push({ stepId: step.id, actionType: step.actionType, field: 'projectId' });
    } else if (step.actionType === 'crm.flow.move_deal' && !hasValidFlowTargetId(step.config.stageId)) {
      missing.push({ stepId: step.id, actionType: step.actionType, field: 'stageId' });
    } else if (
      step.actionType === 'kernel.flow.assign_conversation' &&
      step.config.assigneeUserId !== null &&
      !hasValidFlowTargetId(step.config.assigneeUserId)
    ) {
      missing.push({ stepId: step.id, actionType: step.actionType, field: 'assigneeUserId' });
    }
  }
  return missing;
}

// Serializes creation/installation of the same templateKey within an org so concurrent tabs or admins
// cannot insert two non-archived copies through either kernel.flow.create or kernel.flow.install_template.
async function assertTemplateNotAlreadyInstalled(
  trx: CommandContext['trx'],
  orgId: string,
  templateKey: string,
): Promise<void> {
  await acquireAdvisoryXactLock(
    trx,
    advisoryLockKey('ludy.automation_flow_template', orgId.toLowerCase(), templateKey),
  );
  const existing = await trx
    .selectFrom('ludy_kernel.automation_flow')
    .select(['id'])
    .where('org_id', '=', orgId)
    .where('template_key', '=', templateKey)
    .where('status', '!=', 'archived')
    .limit(1)
    .executeTakeFirst();
  if (existing) {
    throw new DomainError(
      'FLOW_TEMPLATE_ALREADY_INSTALLED',
      409,
      `Flow template ${templateKey} is already installed in this organization`,
      { templateKey, existingFlowId: existing.id },
    );
  }
}

export function computeFlowDerivedMeta(
  triggerEvent: FlowTriggerEvent,
  steps: readonly FlowStep[],
): { requiredModules: string[]; maxRisk: FlowRisk } {
  const modules = new Set<string>();
  const triggerSpec = FLOW_TRIGGER_SPECS[triggerEvent];
  if (triggerSpec.module !== 'kernel') {
    modules.add(triggerSpec.module);
  }
  let maxRisk: FlowRisk = 'R0';
  for (const step of steps) {
    const meta = FLOW_ACTION_REGISTRY[step.actionType];
    if (!meta) {
      throw new DomainError('ACTION_NOT_ALLOWED', 422, `Unsupported flow action: ${step.actionType}`);
    }
    if (meta.module !== 'kernel') {
      modules.add(meta.module);
    }
    if (RISK_ORDER[meta.risk] > RISK_ORDER[maxRisk]) {
      maxRisk = meta.risk;
    }
  }
  return {
    requiredModules: [...modules].sort(),
    maxRisk,
  };
}

function validateConditionFields(triggerEvent: FlowTriggerEvent, conditions: FlowConditions): void {
  const err = validateDslConditionFields(conditions, FLOW_TRIGGER_SPECS[triggerEvent].fields);
  if (err !== null) {
    throw new DomainError('UNKNOWN_CONDITION_FIELD', 422, err);
  }
}

function validateStepConditions(triggerEvent: FlowTriggerEvent, steps: readonly FlowStep[]): void {
  const allowlist = FLOW_TRIGGER_SPECS[triggerEvent].fields;
  for (const step of steps) {
    if (!step.when) continue;
    const err = validateDslConditionFields({ combinator: 'and', rules: [step.when] }, allowlist);
    if (err !== null) {
      throw new DomainError('UNKNOWN_CONDITION_FIELD', 422, err);
    }
  }
}

function vietnamDateIso(now: Date): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Ho_Chi_Minh',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(now);
  const year = parts.find((p) => p.type === 'year')?.value ?? '2026';
  const month = parts.find((p) => p.type === 'month')?.value ?? '01';
  const day = parts.find((p) => p.type === 'day')?.value ?? '01';
  return `${year}-${month}-${day}`;
}

function vietnamClock(now: Date): {
  date: string;
  year: number;
  month: number;
  hour: number;
  weekday: number;
  dayOfMonth: number;
} {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Ho_Chi_Minh',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    hourCycle: 'h23',
    weekday: 'short',
  }).formatToParts(now);
  const year = parts.find((p) => p.type === 'year')?.value ?? '2026';
  const month = parts.find((p) => p.type === 'month')?.value ?? '01';
  const day = parts.find((p) => p.type === 'day')?.value ?? '01';
  const hour = Number(parts.find((p) => p.type === 'hour')?.value ?? '0');
  const wkStr = parts.find((p) => p.type === 'weekday')?.value ?? 'Mon';
  const wkMap: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
  return {
    date: `${year}-${month}-${day}`,
    year: Number(year),
    month: Number(month),
    hour: Number.isFinite(hour) ? hour : 0,
    weekday: wkMap[wkStr] ?? 1,
    dayOfMonth: Number(day),
  };
}

function daysBetweenIsoDates(fromIso: string, toIsoDate: string): number {
  const fromMs = Date.parse(`${fromIso.slice(0, 10)}T00:00:00Z`);
  const toMs = Date.parse(`${toIsoDate.slice(0, 10)}T00:00:00Z`);
  if (Number.isNaN(fromMs) || Number.isNaN(toMs)) return 0;
  return Math.floor((toMs - fromMs) / 86_400_000);
}

function probationDaysLeftBucketOf(daysLeft: number): 'overdue' | 'd7' | 'd14' | 'd30' | 'd60' {
  if (daysLeft <= 0) return 'overdue';
  if (daysLeft <= 7) return 'd7';
  if (daysLeft <= 14) return 'd14';
  if (daysLeft <= 30) return 'd30';
  return 'd60';
}

function contractDaysLeftBucketOf(daysLeft: number): 'overdue' | 'd7' | 'd15' | 'd30' {
  if (daysLeft <= 0) return 'overdue';
  if (daysLeft <= 7) return 'd7';
  if (daysLeft <= 15) return 'd15';
  return 'd30';
}

function journeyDaysOverdueBucketOf(daysOverdue: number): 'd1' | 'd7' | 'd14' {
  if (daysOverdue >= 14) return 'd14';
  if (daysOverdue >= 7) return 'd7';
  return 'd1';
}

interface HrJourneySnapshotRow {
  journey_item_id: string;
  legal_entity_id: string;
  journey_kind: string;
  milestone: string;
  owner_role: string;
  due_on: string | Date;
  days_overdue: number;
}

interface HrOvertimeCapSnapshotRow {
  legal_entity_id: string;
  period_month: string;
  annual_cap_hours: number;
  near_monthly_count: number;
  over_monthly_count: number;
  near_annual_count: number;
  over_annual_count: number;
  over_daily_12h_count: number;
  bucket: string;
}

function overtimeCapBucketOfCounts(counts: {
  overMonthlyCount: number;
  overAnnualCount: number;
  overDaily12hCount: number;
  nearMonthlyCount: number;
  nearAnnualCount: number;
}): 'near' | 'over' | null {
  if (
    counts.overMonthlyCount > 0 ||
    counts.overAnnualCount > 0 ||
    counts.overDaily12hCount > 0
  ) {
    return 'over';
  }
  if (counts.nearMonthlyCount > 0 || counts.nearAnnualCount > 0) {
    return 'near';
  }
  return null;
}

interface HrShiftStaffingGapSnapshotRow {
  legal_entity_id: string;
  critical_count: number;
  warn_count: number;
  total_gaps: number;
  bucket: string;
}

function shiftStaffingGapBucketOfCounts(counts: {
  criticalCount: number;
  warnCount: number;
}): 'warn' | 'critical' | null {
  if (counts.criticalCount > 0) return 'critical';
  if (counts.warnCount > 0) return 'warn';
  return null;
}

function shiftStaffingGapWeekWindow(todayIso: string): { dateFrom: string; dateTo: string } {
  const [y, m, d] = todayIso.split('-').map(Number);
  const dow = new Date(Date.UTC(y!, m! - 1, d!)).getUTCDay();
  const dateFrom = addCalendarDays(todayIso, -((dow + 6) % 7));
  return { dateFrom, dateTo: addCalendarDays(dateFrom, 6) };
}

interface HrLeaveCarryoverExpiringSnapshotRow {
  legal_entity_id: string;
  to_year: number;
  expiring_soon_count: number;
  expired_unprocessed_count: number;
  total_at_risk_count: number;
  earliest_expiry_on: string | Date;
  bucket: string;
}

function resolveLeaveCarryoverHorizonDays(
  triggerConfig: Readonly<Record<string, unknown>> | undefined,
): number {
  const raw = triggerConfig?.horizonDays;
  if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 1) {
    return Math.min(30, Math.max(1, Math.floor(raw)));
  }
  return 30;
}

function leaveCarryoverExpiryBucketOfCounts(args: {
  asOfDate: string;
  earliestExpiryOn: string;
  expiredUnprocessedCount: number;
  expiringSoonCount: number;
}): 'd30' | 'd14' | 'd7' | 'overdue' | null {
  if (args.expiredUnprocessedCount > 0) return 'overdue';
  if (args.expiringSoonCount <= 0) return null;
  const daysLeft = isoDateDiffDays(args.asOfDate, args.earliestExpiryOn);
  if (daysLeft <= 7) return 'd7';
  if (daysLeft <= 14) return 'd14';
  return 'd30';
}

interface HrComplianceDocExpiringSnapshotRow {
  legal_entity_id: string;
  expired_cert_count: number;
  expiring_cert_count: number;
  expired_doc_count: number;
  expiring_doc_count: number;
  missing_mandatory_doc_count: number;
  bucket: string;
  state_digest?: string;
}

async function resolveComplianceDocOrgContext(
  trx: Transaction<Database>,
  orgId: string,
  now: Date,
): Promise<{ asOfDate: string; localizationPack: 'vn' | 'global' }> {
  const tenant = await trx
    .selectFrom('ludy_kernel.tenant')
    .select(['localization_pack', 'country_code'])
    .where('org_id', '=', orgId)
    .executeTakeFirst();
  const localizationPack: 'vn' | 'global' =
    tenant?.localization_pack === 'global' ? 'global' : 'vn';
  const orgTimezone = resolveOrgTimezone({
    localizationPack,
    countryCode: tenant?.country_code ?? null,
  });
  return {
    asOfDate: localDateInTimeZone(now, orgTimezone),
    localizationPack,
  };
}

async function resolveComplianceDocOrgDate(
  trx: Transaction<Database>,
  orgId: string,
  now: Date,
): Promise<string> {
  return (await resolveComplianceDocOrgContext(trx, orgId, now)).asOfDate;
}

function resolveComplianceDocHorizonDays(
  triggerConfig: Readonly<Record<string, unknown>> | undefined,
): number {
  const raw = triggerConfig?.horizonDays;
  if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 1) {
    return Math.min(60, Math.max(1, Math.floor(raw)));
  }
  return 30;
}

function complianceDocExpiryBucketOfCounts(args: {
  expiredCertCount: number;
  expiringCertCount: number;
  expiredDocCount: number;
  expiringDocCount: number;
  missingMandatoryDocCount: number;
}): 'missing_mandatory' | 'expiring_soon' | 'expired' | null {
  if (args.expiredCertCount + args.expiredDocCount > 0) return 'expired';
  if (args.expiringCertCount + args.expiringDocCount > 0) return 'expiring_soon';
  if (args.missingMandatoryDocCount > 0) return 'missing_mandatory';
  return null;
}

function isValidIsoCalendarDate(dateStr: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return false;
  const [y, m, d] = dateStr.split('-').map(Number);
  const ms = Date.UTC(y!, m! - 1, d!);
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === dateStr;
}

function isoDateDiffDays(fromIso: string, toIso: string): number {
  const [fy, fm, fd] = fromIso.split('-').map(Number);
  const [ty, tm, td] = toIso.split('-').map(Number);
  return Math.round((Date.UTC(ty!, tm! - 1, td!) - Date.UTC(fy!, fm! - 1, fd!)) / 86_400_000);
}

function formatSignInstallmentAmount(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '0';
  try {
    const dec = new Decimal(trimmed);
    if (!dec.isFinite() || dec.lte(0)) return '0';
    const fixed = dec.toFixed(4);
    if (!fixed.includes('.')) return fixed;
    return fixed.replace(/\.?0+$/, '') || '0';
  } catch {
    return '0';
  }
}

function signInstallmentBucketOf(daysUntilDue: number): 'overdue' | 'd0' | 'd3' | 'd7' | 'd30' {
  if (daysUntilDue < 0) return 'overdue';
  if (daysUntilDue === 0) return 'd0';
  if (daysUntilDue <= 3) return 'd3';
  if (daysUntilDue <= 7) return 'd7';
  return 'd30';
}

interface HrLifecycleSnapshotRow {
  employee_id: string;
  employment_id: string;
  legal_entity_id: string;
  effective_from: string | Date;
  due_date: string | Date;
  days_left: number;
  contract_type: string;
  term_months: number | null;
  fixed_term_sequence: number | null;
  consecutive_fixed_term_count: number;
  latest_probation_decision: string | null;
  art20_cap_reached: boolean;
}

function normalizeSqlDateIso(val: string | Date): string {
  return typeof val === 'string' ? val.slice(0, 10) : new Date(val).toISOString().slice(0, 10);
}

// Deterministic RFC 4122 v5 UUID from a flow scheduling key so scheduled sweeps deduplicate cleanly.
function deterministicFlowUuid(input: string): string {
  const hash = createHash('sha1').update(`ludy-flow-schedule:${input}`).digest();
  hash[6] = (hash[6]! & 0x0f) | 0x50;
  hash[8] = (hash[8]! & 0x3f) | 0x80;
  const hex = hash.subarray(0, 16).toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

async function resolveDefaultLegalEntityId(trx: Transaction<Database>, orgId: string): Promise<string> {
  const row = await trx
    .selectFrom('ludy_kernel.legal_entity')
    .select('id')
    .where('org_id', '=', orgId)
    .orderBy('is_default', 'desc')
    .orderBy('created_at', 'asc')
    .executeTakeFirst();
  if (!row) {
    throw new DomainError('LEGAL_ENTITY_NOT_FOUND', 404, 'Organization default legal entity not found');
  }
  return row.id;
}

async function assertLegalEntityExistsAndAccessible(
  trx: Transaction<Database>,
  orgId: string,
  legalEntityId: string,
): Promise<void> {
  const entity = await trx
    .selectFrom('ludy_kernel.legal_entity')
    .select('id')
    .where('org_id', '=', orgId)
    .where('id', '=', legalEntityId)
    .executeTakeFirst();
  if (!entity) {
    throw new DomainError('LEGAL_ENTITY_NOT_FOUND', 404, 'Legal entity not found in organization');
  }
  const { rows } = await sql<{ scope: string[] | null }>`
    SELECT ludy_kernel.ctx_le_scope() AS scope
  `.execute(trx);
  const scope = rows[0]?.scope ?? [];
  const lowerId = legalEntityId.toLowerCase();
  const allowed = scope.includes('*') || scope.some((s) => s.toLowerCase() === lowerId);
  if (!allowed) {
    throw new DomainError('LEGAL_ENTITY_NOT_ALLOWED', 403, 'Actor does not have access to this legal entity');
  }
}

function mapFlowRow(
  row: {
    id: string;
    name: string;
    description: string | null;
    template_key: string | null;
    status: string;
    trigger_type: string;
    trigger_event: string;
    trigger_config: unknown;
    conditions: unknown;
    steps: unknown;
    required_modules: string[];
    max_risk: string;
    legal_entity_id: string | null;
    paused_reason: string | null;
    consecutive_fails: number;
    version: number;
    created_by: string;
    updated_by: string;
    enabled_by: string | null;
    enabled_at: Date | string | null;
    created_at: Date | string;
    updated_at: Date | string;
  },
  redactForNonAdmin = false,
): FlowView {
  const parsedSteps = zFlowSteps.safeParse(row.steps);
  const steps = parsedSteps.success
    ? redactForNonAdmin
      ? parsedSteps.data.map((s) => ({ ...s, config: {} }))
      : parsedSteps.data
    : [];
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    templateKey: row.template_key,
    status: row.status as FlowStatus,
    triggerType: row.trigger_type as FlowTriggerType,
    triggerEvent: row.trigger_event,
    triggerConfig: redactForNonAdmin ? {} : asRecord(row.trigger_config),
    conditions: redactForNonAdmin ? {} : asRecord(row.conditions),
    steps,
    requiredModules: [...row.required_modules],
    maxRisk: row.max_risk as FlowRisk,
    legalEntityId: row.legal_entity_id,
    pausedReason: row.paused_reason,
    consecutiveFails: row.consecutive_fails,
    version: row.version,
    createdBy: row.created_by,
    updatedBy: row.updated_by,
    enabledBy: row.enabled_by,
    enabledAt: toIsoNullable(row.enabled_at),
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  };
}

function mapStepRunRow(
  row: {
    id: string;
    run_id: string;
    step_index: number;
    step_id: string;
    step_kind: string;
    action_type: string;
    risk_tier: string;
    execution_mode: string;
    status: string;
    tainted_output: boolean;
    target_command: string | null;
    proposal_id: string | null;
    ai_step_id: string | null;
    input_summary: unknown;
    output_summary: unknown;
    error_code: string | null;
    started_at: Date | string;
    finished_at: Date | string | null;
  },
  redactSummaries = false,
): FlowStepRunView {
  return {
    id: row.id,
    runId: row.run_id,
    stepIndex: row.step_index,
    stepId: row.step_id,
    stepKind: row.step_kind as FlowStepKind,
    actionType: row.action_type,
    riskTier: row.risk_tier as FlowRisk,
    executionMode: row.execution_mode as FlowStepExecutionMode,
    status: row.status as FlowStepStatus,
    taintedOutput: row.tainted_output,
    targetCommand: row.target_command,
    proposalId: row.proposal_id,
    aiStepId: row.ai_step_id,
    inputSummary: redactSummaries ? {} : asRecord(row.input_summary),
    outputSummary: redactSummaries ? {} : asRecord(row.output_summary),
    errorCode: row.error_code,
    startedAt: toIso(row.started_at),
    finishedAt: toIsoNullable(row.finished_at),
  };
}

async function actorCanAccessConversation(
  trx: Transaction<Database>,
  orgId: string,
  actorCtx: AutomationActorContext,
  conversation: { kind: string; channel_connection_id: string },
  requireWrite: boolean,
): Promise<boolean> {
  if (!actorCtx.activeMember || !actorCtx.accountActive) return false;
  // Owners and admins bypass channel_access restrictions, matching ludy_kernel.conversation_access and mayAssign.
  if (actorCtx.role === 'owner' || actorCtx.role === 'admin') return true;
  if (requireWrite && actorCtx.role === 'viewer') return false;
  if (
    conversation.kind === 'direct' ||
    conversation.kind === 'email' ||
    conversation.kind === 'lead'
  ) {
    const needed = requireWrite
      ? ['kernel.conversation.direct.read', 'kernel.conversation.direct.write']
      : ['kernel.conversation.direct.read'];
    const held = await trx
      .selectFrom('ludy_kernel.role_assignment as a')
      .innerJoin('ludy_kernel.role_permission as p', 'p.role_key', 'a.role_key')
      .select('p.permission')
      .where('a.org_id', '=', orgId)
      .where('a.user_id', '=', actorCtx.userId)
      .where('a.legal_entity_id', 'is', null)
      .where('p.permission', 'in', needed)
      .execute();
    const perms = new Set(held.map((r) => r.permission));
    for (const req of needed) {
      if (!perms.has(req)) return false;
    }
  } else if (conversation.kind !== 'comment_thread') {
    return false;
  }
  const channelRows = await trx
    .selectFrom('ludy_kernel.channel_access')
    .select('channel_connection_id')
    .where('org_id', '=', orgId)
    .where('user_id', '=', actorCtx.userId)
    .execute();
  if (
    channelRows.length > 0 &&
    !channelRows.some((r) => r.channel_connection_id === conversation.channel_connection_id)
  ) {
    return false;
  }
  return true;
}

function assertRecordEntityMatchesFlowScope(
  recordEntityId: string | null | undefined,
  flowLegalEntityId: string | null | undefined,
): void {
  if (
    recordEntityId &&
    flowLegalEntityId &&
    recordEntityId.toLowerCase() !== flowLegalEntityId.toLowerCase()
  ) {
    throw new DomainError(
      'RECORD_UNREADABLE',
      403,
      'Target record belongs to a different legal entity than the flow scope',
    );
  }
}

// --- Proposal bridge (FLOW_PROPOSAL_PREPARERS + kernel.proposal.request_from_flow) ---

interface FlowPreparedProposal {
  readonly kind: string;
  readonly title: string;
  readonly payload: Record<string, unknown>;
  readonly legalEntityId: string;
  readonly recurringGeneration?: {
    readonly templateId: string;
    readonly month: string;
    readonly legalEntityId: string;
    readonly templateEditorIds: readonly string[];
  };
}

const FLOW_EXPENSE_BUDGET_CATEGORIES: ReadonlySet<string> = new Set([
  'rent',
  'payroll_bhxh',
  'ads',
  'saas_software',
  'utilities',
  'logistics',
  'office_other',
]);

const FLOW_BUDGET_CATEGORY_LABELS_VI: Readonly<Record<string, string>> = {
  rent: 'Mặt bằng & thuê văn phòng',
  payroll_bhxh: 'Lương & BHXH',
  ads: 'Quảng cáo & Marketing',
  saas_software: 'Phần mềm & SaaS',
  utilities: 'Điện, nước, internet',
  logistics: 'Vận chuyển & giao hàng',
  office_other: 'Văn phòng & chi phí khác',
};

const FLOW_BUDGET_CATEGORY_LABELS_EN: Readonly<Record<string, string>> = {
  rent: 'Rent & Premises',
  payroll_bhxh: 'Payroll & BHXH',
  ads: 'Advertising & Marketing',
  saas_software: 'SaaS & Software',
  utilities: 'Utilities & Telecom',
  logistics: 'Logistics & Delivery',
  office_other: 'Office & Other Operating',
};

const FLOW_PERIOD_YM_RE = /^20\d{2}-(0[1-9]|1[0-2])$/;
const FLOW_DATE_ISO_RE_SQL = '^[0-9]{4}-[0-9]{2}-[0-9]{2}$';
const FLOW_MONTH_END_WINDOW_SET: ReadonlySet<string> = new Set(MONTH_END_WINDOW_KEYS);
const FLOW_RECURRING_BLOCKING_STATUSES = ['pending', 'approved', 'executed'] as const;

interface FinanceMonthEndReadiness {
  readonly periodLocked: boolean;
  readonly hasData: boolean;
  readonly status: 'no_data' | 'ready' | 'needs_review';
  readonly pendingProposals: number;
  readonly unbookedBankLines: number;
  readonly portalListsCount: number;
  readonly stockCloseOpen: boolean;
  readonly openItemsCount: number;
}

function flowMonthEndQuarterPeriod(periodYm: string): string {
  const monthNum = Number(periodYm.slice(5, 7));
  const quarter = Math.floor((monthNum - 1) / 3) + 1;
  return `${periodYm.slice(0, 4)}-Q${quarter}`;
}

const FLOW_MONTH_END_STATUS_LABELS_VI: Readonly<Record<string, string>> = {
  no_data: 'chưa có dữ liệu',
  ready: 'sẵn sàng',
  needs_review: 'cần rà soát',
};

const FLOW_MONTH_END_STATUS_LABELS_EN: Readonly<Record<string, string>> = {
  no_data: 'no data yet',
  ready: 'ready',
  needs_review: 'needs review',
};

const FLOW_TAX_DEADLINE_OBLIGATION_LABELS_VI: Readonly<Record<string, string>> = {
  vat_return: 'Tờ khai thuế GTGT',
  pit_withholding: 'Tờ khai thuế TNCN khấu trừ',
  cit_provisional: 'Tạm nộp thuế TNDN',
  cit_finalization: 'Quyết toán thuế TNDN',
  pit_finalization: 'Quyết toán thuế TNCN',
  financial_statements: 'Báo cáo tài chính năm',
  license_fee: 'Lệ phí môn bài',
  fct_withholding: 'Thuế nhà thầu nước ngoài (FCT)',
};

const FLOW_TAX_DEADLINE_OBLIGATION_LABELS_EN: Readonly<Record<string, string>> = {
  vat_return: 'VAT return',
  pit_withholding: 'PIT withholding return',
  cit_provisional: 'CIT provisional payment',
  cit_finalization: 'CIT finalization return',
  pit_finalization: 'PIT finalization return',
  financial_statements: 'Annual financial statements',
  license_fee: 'Business license fee',
  fct_withholding: 'Foreign Contractor Tax (FCT)',
};

const FLOW_TAX_DEADLINE_READINESS_LABELS_VI: Readonly<Record<string, string>> = {
  no_data: 'chưa có dữ liệu',
  ready: 'sẵn sàng',
  attention: 'cần chú ý',
  blocked: 'bị chặn',
  filed: 'đã nộp',
  receipt_stored: 'đã lưu biên nhận',
};

const FLOW_TAX_DEADLINE_READINESS_LABELS_EN: Readonly<Record<string, string>> = {
  no_data: 'no data yet',
  ready: 'ready',
  attention: 'attention needed',
  blocked: 'blocked',
  filed: 'filed',
  receipt_stored: 'receipt stored',
};

interface FlowTaxDeadlineCandidateShape {
  readonly legalEntityId: string;
  readonly hasData: boolean;
  readonly status: 'active' | 'no_data';
  readonly obligation: string | null;
  readonly period: string | null;
  readonly dueDate: string | null;
  readonly daysLeft: number | null;
  readonly bucket: TaxDeadlineBucketKey | null;
  readonly overdue: boolean;
  readonly readiness: string;
  readonly blockerCount: number;
  readonly attentionCount: number;
  readonly overdueCount: number;
  readonly dueSoon7dCount: number;
  readonly blockedCount: number;
  readonly fctOpenCount: number;
  readonly runKey: string | null;
}

function flowTaxDeadlineObligationLabel(obligation: string, language: 'vi' | 'en' = 'vi'): string {
  return language === 'en'
    ? (FLOW_TAX_DEADLINE_OBLIGATION_LABELS_EN[obligation] ?? obligation)
    : (FLOW_TAX_DEADLINE_OBLIGATION_LABELS_VI[obligation] ?? obligation);
}

function flowTaxDeadlineReadinessLabel(readiness: string, language: 'vi' | 'en' = 'vi'): string {
  return language === 'en'
    ? (FLOW_TAX_DEADLINE_READINESS_LABELS_EN[readiness] ?? readiness)
    : (FLOW_TAX_DEADLINE_READINESS_LABELS_VI[readiness] ?? readiness);
}

function flowTaxDeadlineFallbackSummary(
  triggerMap: ReadonlyMap<string, unknown>,
  language: 'vi' | 'en',
): string {
  const obligation = String(triggerMap.get('taxDeadline.obligation') ?? '');
  const obligationText = flowTaxDeadlineObligationLabel(obligation, language);
  const period = String(triggerMap.get('taxDeadline.period') ?? '');
  const dueDate = String(triggerMap.get('taxDeadline.dueDate') ?? '');
  const rawBucket = String(triggerMap.get('taxDeadline.bucket') ?? 'd14');
  const bucket: TaxDeadlineBucketKey = (TAX_DEADLINE_BUCKET_KEYS as readonly string[]).includes(rawBucket)
    ? (rawBucket as TaxDeadlineBucketKey)
    : 'd14';
  const rawDays = triggerMap.get('taxDeadline.daysLeft');
  const daysLeft = typeof rawDays === 'number' && Number.isFinite(rawDays) ? rawDays : 0;
  const bucketText = formatTaxDeadlineBucketLabel(bucket, daysLeft, language);
  const readiness = String(triggerMap.get('taxDeadline.readiness') ?? 'no_data');
  const readinessText = flowTaxDeadlineReadinessLabel(readiness, language);
  const blockerCount = Number(triggerMap.get('taxDeadline.blockerCount') ?? 0);
  const attentionCount = Number(triggerMap.get('taxDeadline.attentionCount') ?? 0);
  const overdueCount = Number(triggerMap.get('taxDeadline.overdueCount') ?? 0);
  const dueSoon7dCount = Number(triggerMap.get('taxDeadline.dueSoon7dCount') ?? 0);
  const blockedCount = Number(triggerMap.get('taxDeadline.blockedCount') ?? 0);
  if (language === 'en') {
    return `Tax deadline alert for ${obligationText} ${period} (${bucketText}, due ${dueDate}, readiness: ${readinessText}): ${blockerCount} blockers, ${attentionCount} attention notes. Calendar totals: ${overdueCount} overdue, ${dueSoon7dCount} due in 7d, ${blockedCount} blocked. File manually on GDT portal (ADR-0036 O3) and upload receipt (#8257).`;
  }
  return `Cảnh báo hạn thuế ${obligationText} kỳ ${period} (${bucketText}, hạn ${dueDate}, trạng thái: ${readinessText}): ${blockerCount} điểm chặn, ${attentionCount} lưu ý cần kiểm tra. Toàn bộ lịch thuế: ${overdueCount} quá hạn, ${dueSoon7dCount} sắp đến hạn trong 7 ngày, ${blockedCount} mục bị chặn.`;
}

async function fetchTaxDeadlineCandidateForDispatch(
  ctx: Pick<CommandContext, 'trx' | 'orgId' | 'installed' | 'query' | 'now'>,
  ref: NormalizedTriggerRef,
  actorCtx: AutomationActorContext,
  flowLegalEntityId: string | null,
): Promise<FlowTaxDeadlineCandidateShape | null | 'module_disabled'> {
  const { rows: appRows } = await sql<{ enabled: boolean }>`
    SELECT ludy_kernel.org_app_on(${ctx.orgId}::uuid, 'finance') AS enabled`.execute(ctx.trx);
  if (appRows[0]?.enabled !== true) {
    return 'module_disabled';
  }
  if (!ctx.installed('finance')) {
    return 'module_disabled';
  }
  const legalEntityId = ref.ids.legalEntityId ?? ref.recordId;
  if (!legalEntityId || !entityAllowed(legalEntityId, flowLegalEntityId, actorCtx)) {
    return null;
  }
  const obligation = typeof ref.scalars.obligation === 'string' ? ref.scalars.obligation : null;
  const period = typeof ref.scalars.period === 'string' ? ref.scalars.period : null;
  const dueDate =
    typeof ref.scalars.dueDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(ref.scalars.dueDate)
      ? ref.scalars.dueDate
      : null;
  const lookup = await ctx.query<FlowTaxDeadlineCandidateShape[]>('finance.flow.tax_deadline_candidates_eval', {
    legalEntityId,
    asOfDate: vietnamDateIso(ctx.now),
    horizonDays: 14,
    limit: 50,
    includeNoData: true,
    includeReadiness: true,
    ...(obligation ? { filterObligation: obligation } : {}),
    ...(period ? { filterPeriod: period } : {}),
    ...(dueDate ? { filterDueDate: dueDate } : {}),
  });
  if (lookup.status !== 'ok') {
    return 'module_disabled';
  }
  const rows = lookup.value;
  if (rows.length === 0) return null;
  if (obligation && period && dueDate) {
    return (
      rows.find(
        (r) =>
          !r.hasData ||
          (r.obligation === obligation && r.period === period && r.dueDate === dueDate),
      ) ?? null
    );
  }
  return rows[0] ?? null;
}

interface FlowOverduePayableCandidateShape {
  readonly legalEntityId: string;
  readonly hasData: boolean;
  readonly status: 'active' | 'no_data';
  readonly asOfDate: string;
  readonly bucket: PayableOverdueBucketKey | null;
  readonly currency: string;
  readonly bucketAmountDue: string;
  readonly bucketSupplierCount: number;
  readonly bucketDocumentCount: number;
  readonly maxDaysOverdue: number;
  readonly oldestDueDate: string | null;
  readonly totalOverdueAmount: string;
  readonly totalOverdueSupplierCount: number;
  readonly totalOverdueDocumentCount: number;
  readonly estimatedDueDates: boolean;
  readonly truncated: boolean;
  readonly runKey: string | null;
}

function flowPayableOverdueFallbackSummary(
  triggerMap: ReadonlyMap<string, unknown>,
  language: 'vi' | 'en',
): string {
  const rawBucket = String(triggerMap.get('payableOverdue.bucket') ?? 'overdue_1_30');
  const bucket: PayableOverdueBucketKey = (PAYABLE_OVERDUE_BUCKET_KEYS as readonly string[]).includes(rawBucket)
    ? (rawBucket as PayableOverdueBucketKey)
    : 'overdue_1_30';
  const bucketText = formatPayableOverdueBucketLabel(bucket, language);
  const asOfDate = String(triggerMap.get('payableOverdue.asOfDate') ?? '');
  const currency = String(triggerMap.get('payableOverdue.currency') ?? 'VND');
  const bucketSupplierCount = Number(triggerMap.get('payableOverdue.bucketSupplierCount') ?? 0);
  const bucketDocumentCount = Number(triggerMap.get('payableOverdue.bucketDocumentCount') ?? 0);
  const maxDaysOverdue = Number(triggerMap.get('payableOverdue.maxDaysOverdue') ?? 0);
  const oldestDueDate = String(triggerMap.get('payableOverdue.oldestDueDate') ?? '');
  const totalOverdueSupplierCount = Number(triggerMap.get('payableOverdue.totalOverdueSupplierCount') ?? 0);
  const totalOverdueDocumentCount = Number(triggerMap.get('payableOverdue.totalOverdueDocumentCount') ?? 0);
  const totalOverdueAmount = String(triggerMap.get('payableOverdue.totalOverdueAmount') ?? '0');
  const estimated = triggerMap.get('payableOverdue.estimatedDueDates') === true;
  const truncated = triggerMap.get('payableOverdue.truncated') === true;
  if (language === 'en') {
    const estNote = estimated ? ' Some due dates use standard payable terms.' : '';
    const truncNote = truncated ? ' Read bounds reached; totals cover top balances and newest documents.' : '';
    return `Overdue supplier payables (TK 331) alert (${bucketText}, as of ${asOfDate}): ${bucketDocumentCount} documents across ${bucketSupplierCount} suppliers (max ${maxDaysOverdue} days, oldest due ${oldestDueDate}). Entity overdue total: ${totalOverdueDocumentCount} documents across ${totalOverdueSupplierCount} suppliers (${totalOverdueAmount} ${currency}).${estNote}${truncNote} Zero automatic payment.`;
  }
  const estNote = estimated ? ' Một số ngày đến hạn được ước tính theo kỳ hạn chuẩn.' : '';
  const truncNote = truncated ? ' Đã chạm giới hạn đọc; số liệu phản ánh các số dư lớn nhất và hóa đơn mới nhất.' : '';
  return `Cảnh báo công nợ phải trả TK 331 quá hạn (${bucketText}, tính đến ${asOfDate}): ${bucketDocumentCount} hóa đơn của ${bucketSupplierCount} nhà cung cấp (tối đa ${maxDaysOverdue} ngày, hạn cũ nhất ${oldestDueDate}). Tổng toàn bộ quá hạn: ${totalOverdueDocumentCount} hóa đơn của ${totalOverdueSupplierCount} nhà cung cấp (${totalOverdueAmount} ${currency}).${estNote}${truncNote} Không tự động chi tiền.`;
}

function flowOriginalFlaggedFallbackSummary(
  triggerMap: ReadonlyMap<string, unknown>,
  language: 'vi' | 'en',
): string {
  const differs = triggerMap.get('original.differs') === true;
  const rawSig = triggerMap.get('original.signature');
  if (language === 'en') {
    const sigText =
      rawSig === 'verified' ? 'verified' : rawSig === 'unverified' ? 'unverified' : 'missing';
    const diffText = differs
      ? 'figures differ from the posted document'
      : 'figures match the posted document';
    return `Original XML invoice flagged for review (${diffText}; digital signature: ${sigText}). Open the Inbox proposal to inspect and choose a remedy if needed. The ledger was not changed automatically.`;
  }
  const sigText =
    rawSig === 'verified' ? 'hợp lệ' : rawSig === 'unverified' ? 'chưa xác minh được' : 'không có';
  const diffText = differs
    ? 'số liệu khác chứng từ đã ghi sổ'
    : 'số liệu khớp chứng từ đã ghi sổ';
  return `Hóa đơn gốc XML cần kiểm tra (${diffText}; chữ ký số: ${sigText}). Mở đề xuất trong Hộp duyệt để xem đối chiếu và chọn hướng xử lý nếu cần. Sổ sách không tự động thay đổi.`;
}

async function fetchPayableOverdueCandidateForDispatch(
  ctx: Pick<CommandContext, 'trx' | 'orgId' | 'installed' | 'query' | 'now'>,
  ref: NormalizedTriggerRef,
  actorCtx: AutomationActorContext,
  flowLegalEntityId: string | null,
  triggerConfig: Record<string, unknown>,
): Promise<FlowOverduePayableCandidateShape | null | 'module_disabled'> {
  const { rows: appRows } = await sql<{ enabled: boolean }>`
    SELECT ludy_kernel.org_app_on(${ctx.orgId}::uuid, 'finance') AS enabled`.execute(ctx.trx);
  if (appRows[0]?.enabled !== true) {
    return 'module_disabled';
  }
  if (!ctx.installed('finance')) {
    return 'module_disabled';
  }
  const legalEntityId = ref.ids.legalEntityId ?? ref.recordId;
  if (!legalEntityId || !entityAllowed(legalEntityId, flowLegalEntityId, actorCtx)) {
    return null;
  }
  const entityRow = await ctx.trx
    .selectFrom('ludy_kernel.legal_entity')
    .select('id')
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', legalEntityId)
    .executeTakeFirst();
  if (!entityRow) {
    return null;
  }
  const rawBucket = typeof ref.scalars.bucket === 'string' ? ref.scalars.bucket : null;
  const bucket =
    rawBucket !== null && (PAYABLE_OVERDUE_BUCKET_KEYS as readonly string[]).includes(rawBucket)
      ? (rawBucket as PayableOverdueBucketKey)
      : null;
  const minOverdueDays =
    typeof triggerConfig.minOverdueDays === 'number' &&
    Number.isFinite(triggerConfig.minOverdueDays) &&
    triggerConfig.minOverdueDays >= 1
      ? Math.min(Math.floor(triggerConfig.minOverdueDays), 365)
      : 1;
  const lookup = await ctx.query<FlowOverduePayableCandidateShape[]>(
    'finance.flow.overdue_payable_candidates_eval',
    {
      legalEntityId,
      asOfDate: vietnamDateIso(ctx.now),
      minOverdueDays,
      limit: 50,
      includeNoData: false,
      ...(bucket ? { filterBucket: bucket } : {}),
    },
  );
  if (lookup.status !== 'ok') {
    return 'module_disabled';
  }
  const rows = lookup.value;
  if (rows.length === 0) return null;
  if (bucket) {
    return rows.find((r) => r.hasData && r.bucket === bucket) ?? null;
  }
  return rows[0] ?? null;
}

interface FlowOverdueAdvanceCandidateShape {
  readonly legalEntityId: string;
  readonly hasData: boolean;
  readonly status: 'active' | 'no_data';
  readonly asOfDate: string;
  readonly accountCode: string;
  readonly bucket: AdvanceOverdueBucketKey;
  readonly currency: string;
  readonly bucketBalance: string;
  readonly bucketPersonCount: number;
  readonly maxDaysOpen: number;
  readonly totalOverdueBalance: string;
  readonly totalOverduePersonCount: number;
  readonly unnamedBalance: string;
  readonly overSettledCount: number;
  readonly overSettledTotal: string;
  readonly truncated: boolean;
  readonly runKey: string;
}

function flowAdvanceOverdueFallbackSummary(
  triggerMap: ReadonlyMap<string, unknown>,
  language: 'vi' | 'en',
): string {
  const rawBucket = String(triggerMap.get('advanceOverdue.bucket') ?? '31_60');
  const bucket: AdvanceOverdueBucketKey = (
    ADVANCE_OVERDUE_BUCKET_KEYS as readonly string[]
  ).includes(rawBucket)
    ? (rawBucket as AdvanceOverdueBucketKey)
    : '31_60';
  const bucketText = formatAdvanceOverdueBucketLabel(bucket, language);
  const asOfDate = String(triggerMap.get('advanceOverdue.asOfDate') ?? '');
  const accountCode = String(triggerMap.get('advanceOverdue.accountCode') ?? '141');
  const currency = String(triggerMap.get('advanceOverdue.currency') ?? 'VND');
  const bucketPersonCount = Number(triggerMap.get('advanceOverdue.bucketPersonCount') ?? 0);
  const maxDaysOpen = Number(triggerMap.get('advanceOverdue.maxDaysOpen') ?? 0);
  const totalOverduePersonCount = Number(triggerMap.get('advanceOverdue.totalOverduePersonCount') ?? 0);
  const totalOverdueBalance = String(triggerMap.get('advanceOverdue.totalOverdueBalance') ?? '0');
  const unnamedBalance = String(triggerMap.get('advanceOverdue.unnamedBalance') ?? '0');
  const overSettledCount = Number(triggerMap.get('advanceOverdue.overSettledCount') ?? 0);
  const overSettledTotal = String(triggerMap.get('advanceOverdue.overSettledTotal') ?? '0');
  const truncated = triggerMap.get('advanceOverdue.truncated') === true;
  if (language === 'en') {
    const truncNote = truncated ? ' Read bounds reached; totals cover the largest balances.' : '';
    return `Overdue employee advances (TK ${accountCode}) alert (${bucketText}, as of ${asOfDate}): ${bucketPersonCount} employees (max ${maxDaysOpen} days open). Entity overdue total: ${totalOverduePersonCount} employees (${totalOverdueBalance} ${currency}); unnamed balance ${unnamedBalance} ${currency}; over-settled ${overSettledCount} (${overSettledTotal} ${currency}).${truncNote} Zero employee names or party IDs exposed; zero automatic payroll deduction or ledger writes.`;
  }
  const truncNote = truncated ? ' Đã chạm giới hạn đọc; số liệu phản ánh các số dư lớn nhất.' : '';
  return `Cảnh báo tạm ứng nhân viên TK ${accountCode} quá hạn (${bucketText}, tính đến ${asOfDate}): ${bucketPersonCount} nhân sự (tối đa ${maxDaysOpen} ngày). Tổng toàn bộ quá hạn: ${totalOverduePersonCount} nhân sự (${totalOverdueBalance} ${currency}); số dư chưa gắn người ${unnamedBalance} ${currency}; hoàn ứng vượt ${overSettledCount} trường hợp (${overSettledTotal} ${currency}).${truncNote} Không nêu tên hay mã nhân viên; không tự động khấu trừ lương hay ghi sổ.`;
}

async function fetchAdvanceOverdueCandidateForDispatch(
  ctx: Pick<CommandContext, 'trx' | 'orgId' | 'installed' | 'query' | 'now'>,
  ref: NormalizedTriggerRef,
  actorCtx: AutomationActorContext,
  flowLegalEntityId: string | null,
  triggerConfig: Readonly<Record<string, unknown>>,
): Promise<FlowOverdueAdvanceCandidateShape | null | 'module_disabled'> {
  const { rows: appRows } = await sql<{ enabled: boolean }>`
    SELECT ludy_kernel.org_app_on(${ctx.orgId}::uuid, 'finance') AS enabled`.execute(ctx.trx);
  if (appRows[0]?.enabled !== true) {
    return 'module_disabled';
  }
  if (!ctx.installed('finance')) {
    return 'module_disabled';
  }
  const legalEntityId = ref.ids.legalEntityId ?? ref.recordId;
  if (!legalEntityId || !entityAllowed(legalEntityId, flowLegalEntityId, actorCtx)) {
    return null;
  }
  const entityRow = await ctx.trx
    .selectFrom('ludy_kernel.legal_entity')
    .select('id')
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', legalEntityId)
    .executeTakeFirst();
  if (!entityRow) {
    return null;
  }
  const rawBucket = typeof ref.scalars.bucket === 'string' ? ref.scalars.bucket : null;
  const bucket =
    rawBucket !== null && (ADVANCE_OVERDUE_BUCKET_KEYS as readonly string[]).includes(rawBucket)
      ? (rawBucket as AdvanceOverdueBucketKey)
      : null;
  const minOverdueDays =
    typeof triggerConfig.minOverdueDays === 'number' &&
    Number.isFinite(triggerConfig.minOverdueDays) &&
    triggerConfig.minOverdueDays >= 31
      ? Math.min(Math.floor(triggerConfig.minOverdueDays), 365)
      : 31;
  const lookup = await ctx.query<FlowOverdueAdvanceCandidateShape[]>(
    'finance.flow.overdue_advance_candidates_eval',
    {
      legalEntityId,
      asOfDate: vietnamDateIso(ctx.now),
      minOverdueDays,
      limit: 50,
      ...(bucket ? { filterBucket: bucket } : {}),
    },
  );
  if (lookup.status !== 'ok') {
    return 'module_disabled';
  }
  const rows = lookup.value;
  if (rows.length === 0) return null;
  if (bucket) {
    return rows.find((r) => r.hasData && r.bucket === bucket) ?? null;
  }
  return rows[0] ?? null;
}

interface FlowBankBalanceMismatchCandidateShape {
  readonly legalEntityId: string;
  readonly hasData: boolean;
  readonly status: 'active' | 'no_data';
  readonly asOfDate: string;
  readonly accountCode: string;
  readonly statementDate: string;
  readonly driftBucket: BankBalanceDriftBucketKey;
  readonly currency: string;
  readonly statementBalance: string;
  readonly ledgerBalance: string;
  readonly difference: string;
  readonly absDifference: string;
  readonly likelyCause: string;
  readonly manualVoucherCount: number;
  readonly duplicateLineCount: number;
  readonly balanceBreakCount: number;
  readonly runKey: string;
}

function flowBankBalanceMismatchFallbackSummary(
  triggerMap: ReadonlyMap<string, unknown>,
  language: 'vi' | 'en',
): string {
  const rawBucket = String(triggerMap.get('bankMismatch.driftBucket') ?? 'minor');
  const driftBucket: BankBalanceDriftBucketKey = (
    BANK_BALANCE_DRIFT_BUCKET_KEYS as readonly string[]
  ).includes(rawBucket)
    ? (rawBucket as BankBalanceDriftBucketKey)
    : 'minor';
  const currency = String(triggerMap.get('bankMismatch.currency') ?? 'VND');
  const bucketText = formatBankBalanceDriftBucketLabel(driftBucket, language, currency);
  const statementDate = String(triggerMap.get('bankMismatch.statementDate') ?? '');
  const likelyCause = String(triggerMap.get('bankMismatch.likelyCause') ?? 'unknown');
  const causeText = formatBankBalanceLikelyCauseLabel(likelyCause, language);
  const manualVoucherCount = Number(triggerMap.get('bankMismatch.manualVoucherCount') ?? 0);
  const duplicateLineCount = Number(triggerMap.get('bankMismatch.duplicateLineCount') ?? 0);
  const balanceBreakCount = Number(triggerMap.get('bankMismatch.balanceBreakCount') ?? 0);
  if (language === 'en') {
    return `Bank statement running balance mismatch (drift ${bucketText}, statement date ${statementDate}): likely cause is ${causeText}. Diagnostic counts: ${manualVoucherCount} manual vouchers, ${duplicateLineCount} potential duplicate lines, ${balanceBreakCount} running balance gaps. Zero automatic ledger edits or postings.`;
  }
  return `Cảnh báo lệch số dư sao kê ngân hàng (mức lệch ${bucketText}, ngày sao kê ${statementDate}): nguyên nhân gợi ý là ${causeText}. Chỉ số chẩn đoán: ${manualVoucherCount} chứng từ nhập tay, ${duplicateLineCount} dòng nghi trùng, ${balanceBreakCount} điểm đứt gãy chuỗi số dư. Không tự động điều chỉnh sổ hay ghi sổ.`;
}

async function fetchBankBalanceMismatchCandidateForDispatch(
  ctx: Pick<CommandContext, 'trx' | 'orgId' | 'installed' | 'query' | 'now'>,
  ref: NormalizedTriggerRef,
  actorCtx: AutomationActorContext,
  flowLegalEntityId: string | null,
): Promise<FlowBankBalanceMismatchCandidateShape | null | 'module_disabled'> {
  const { rows: appRows } = await sql<{ enabled: boolean }>`
    SELECT ludy_kernel.org_app_on(${ctx.orgId}::uuid, 'finance') AS enabled`.execute(ctx.trx);
  if (appRows[0]?.enabled !== true) {
    return 'module_disabled';
  }
  if (!ctx.installed('finance')) {
    return 'module_disabled';
  }
  const legalEntityId = ref.ids.legalEntityId ?? ref.recordId;
  if (!legalEntityId || !entityAllowed(legalEntityId, flowLegalEntityId, actorCtx)) {
    return null;
  }
  const entityRow = await ctx.trx
    .selectFrom('ludy_kernel.legal_entity')
    .select('id')
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', legalEntityId)
    .executeTakeFirst();
  if (!entityRow) {
    return null;
  }
  const accountCode = typeof ref.scalars.accountCode === 'string' ? ref.scalars.accountCode : null;
  const statementDate = typeof ref.scalars.statementDate === 'string' ? ref.scalars.statementDate : null;
  const rawBucket = typeof ref.scalars.driftBucket === 'string' ? ref.scalars.driftBucket : null;
  const driftBucket =
    rawBucket !== null && (BANK_BALANCE_DRIFT_BUCKET_KEYS as readonly string[]).includes(rawBucket)
      ? (rawBucket as BankBalanceDriftBucketKey)
      : null;
  const lookup = await ctx.query<FlowBankBalanceMismatchCandidateShape[]>(
    'finance.flow.bank_balance_mismatch_candidates_eval',
    {
      legalEntityId,
      asOfDate: vietnamDateIso(ctx.now),
      limit: 50,
      ...(accountCode ? { filterAccountCode: accountCode } : {}),
      ...(statementDate ? { filterStatementDate: statementDate } : {}),
      ...(driftBucket ? { filterDriftBucket: driftBucket } : {}),
    },
  );
  if (lookup.status !== 'ok') {
    return 'module_disabled';
  }
  const rows = lookup.value;
  if (rows.length === 0) return null;
  return (
    rows.find(
      (r) =>
        r.hasData &&
        (!accountCode || r.accountCode === accountCode) &&
        (!statementDate || r.statementDate === statementDate) &&
        (!driftBucket || r.driftBucket === driftBucket),
    ) ?? null
  );
}

interface FlowStockLowCandidateShape {
  readonly legalEntityId: string;
  readonly hasData: boolean;
  readonly status: 'active' | 'no_data';
  readonly asOfDate: string;
  readonly itemId: string;
  readonly itemCode: string;
  readonly itemName: string;
  readonly unit: string;
  readonly bucket: StockLowBucketKey;
  readonly leadDays: number;
  readonly onHand: string;
  readonly dailyOut: string;
  readonly coverDays: number;
  readonly suggestedQuantity: string;
  readonly runKey: string;
}

function flowStockLowFallbackSummary(
  triggerMap: ReadonlyMap<string, unknown>,
  language: 'vi' | 'en',
): string {
  const rawBucket = String(triggerMap.get('stockLow.bucket') ?? 'warning');
  const bucket: StockLowBucketKey = (STOCK_LOW_BUCKET_KEYS as readonly string[]).includes(rawBucket)
    ? (rawBucket as StockLowBucketKey)
    : 'warning';
  const bucketText = formatStockLowBucketLabel(bucket, language);
  const coverDays = Number(triggerMap.get('stockLow.coverDays') ?? 0);
  const leadDays = Number(triggerMap.get('stockLow.leadDays') ?? 14);
  if (language === 'en') {
    return `Low-stock reorder alert (urgency ${bucketText}): estimated stock cover is ${coverDays} day(s) against ${leadDays} supplier lead day(s). Review in Ludy Finance (Stock / Low stock) before placing a manual order. Zero automatic purchase orders or outbound supplier messages.`;
  }
  return `Cảnh báo hàng sắp hết (mức độ ${bucketText}): tồn kho dự kiến đủ dùng khoảng ${coverDays} ngày so với thời gian giao hàng ${leadDays} ngày. Vui lòng kiểm tra trong Ludy Tài chính (Hàng hóa / Sắp hết hàng) trước khi đặt hàng thủ công. Không tự động tạo đơn đặt hàng hay gửi email/Zalo cho nhà cung cấp.`;
}

async function fetchStockLowCandidateForDispatch(
  ctx: Pick<CommandContext, 'trx' | 'orgId' | 'installed' | 'query' | 'now'>,
  ref: NormalizedTriggerRef,
  actorCtx: AutomationActorContext,
  flowLegalEntityId: string | null,
  triggerConfig: Readonly<Record<string, unknown>>,
): Promise<FlowStockLowCandidateShape | null | 'module_disabled'> {
  const { rows: appRows } = await sql<{ enabled: boolean }>`
    SELECT ludy_kernel.org_app_on(${ctx.orgId}::uuid, 'finance') AS enabled`.execute(ctx.trx);
  if (appRows[0]?.enabled !== true) {
    return 'module_disabled';
  }
  if (!ctx.installed('finance')) {
    return 'module_disabled';
  }
  const legalEntityId = ref.ids.legalEntityId;
  if (!legalEntityId || !entityAllowed(legalEntityId, flowLegalEntityId, actorCtx)) {
    return null;
  }
  const entityRow = await ctx.trx
    .selectFrom('ludy_kernel.legal_entity')
    .select('id')
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', legalEntityId)
    .executeTakeFirst();
  if (!entityRow) {
    return null;
  }
  const itemId = ref.ids.itemId ?? null;
  const rawBucket = typeof ref.scalars.bucket === 'string' ? ref.scalars.bucket : null;
  const bucket =
    rawBucket !== null && (STOCK_LOW_BUCKET_KEYS as readonly string[]).includes(rawBucket)
      ? (rawBucket as StockLowBucketKey)
      : null;
  const asOfDate =
    typeof ref.scalars.asOfDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(ref.scalars.asOfDate)
      ? ref.scalars.asOfDate
      : null;
  const leadDays =
    typeof triggerConfig.leadDays === 'number' &&
    Number.isInteger(triggerConfig.leadDays) &&
    triggerConfig.leadDays >= 1
      ? Math.min(triggerConfig.leadDays, STOCK_LEAD_DAYS_MAX)
      : undefined;
  const lookup = await ctx.query<FlowStockLowCandidateShape[]>(
    'finance.flow.low_stock_candidates_eval',
    {
      legalEntityId,
      ...(leadDays !== undefined ? { leadDays } : {}),
      limit: 50,
      ...(itemId ? { filterItemId: itemId } : {}),
      ...(bucket ? { filterBucket: bucket } : {}),
    },
  );
  if (lookup.status !== 'ok') {
    return 'module_disabled';
  }
  const rows = lookup.value;
  if (rows.length === 0) return null;
  return (
    rows.find(
      (r) =>
        r.hasData &&
        (!itemId || r.itemId === itemId) &&
        (!bucket || r.bucket === bucket) &&
        (!asOfDate || r.asOfDate.slice(0, 7) === asOfDate.slice(0, 7)),
    ) ?? null
  );
}

interface FlowFxRevaluationCandidateShape {
  readonly legalEntityId: string;
  readonly hasData: boolean;
  readonly status: 'active' | 'no_data';
  readonly asOfDate: string;
  readonly reportingDate: string;
  readonly period: string;
  readonly regime: string;
  readonly destination: FxRevaluationDestination;
  readonly currency: string;
  readonly bookCurrency: string;
  readonly itemCount: number;
  readonly arCount: number;
  readonly apCount: number;
  readonly arForeignTotal: string;
  readonly apForeignTotal: string;
  readonly arBookTotal: string;
  readonly apBookTotal: string;
  readonly exposureBookTotal: string;
  readonly hasPendingProposal: boolean;
  readonly truncated: boolean;
  readonly runKey: string;
}

function flowFxRevaluationFallbackSummary(
  triggerMap: ReadonlyMap<string, unknown>,
  language: 'vi' | 'en',
): string {
  const rawDest = String(triggerMap.get('fxReval.destination') ?? 'tt133_413_net');
  const destination: FxRevaluationDestination = (
    FX_REVALUATION_DESTINATIONS as readonly string[]
  ).includes(rawDest)
    ? (rawDest as FxRevaluationDestination)
    : 'tt133_413_net';
  const destinationText = formatFxRevaluationDestinationLabel(destination, language);
  const asOfDate = String(triggerMap.get('fxReval.asOfDate') ?? '');
  const reportingDate = String(triggerMap.get('fxReval.reportingDate') ?? asOfDate);
  const period = String(triggerMap.get('fxReval.period') ?? '');
  const currency = String(triggerMap.get('fxReval.currency') ?? '');
  const bookCurrency = String(triggerMap.get('fxReval.bookCurrency') ?? 'VND');
  const itemCount = Number(triggerMap.get('fxReval.itemCount') ?? 0);
  const arCount = Number(triggerMap.get('fxReval.arCount') ?? 0);
  const apCount = Number(triggerMap.get('fxReval.apCount') ?? 0);
  const arForeignTotal = String(triggerMap.get('fxReval.arForeignTotal') ?? '0');
  const apForeignTotal = String(triggerMap.get('fxReval.apForeignTotal') ?? '0');
  const arBookTotal = String(triggerMap.get('fxReval.arBookTotal') ?? '0');
  const apBookTotal = String(triggerMap.get('fxReval.apBookTotal') ?? '0');
  const hasPendingProposal = triggerMap.get('fxReval.hasPendingProposal') === true;
  const truncated = triggerMap.get('fxReval.truncated') === true;
  if (language === 'en') {
    const pendingNote = hasPendingProposal ? ' Proposal pending in Inbox.' : '';
    const truncNote = truncated ? ' Scan capped; open Ludy Finance.' : '';
    return `FX reval ${currency} (${period}, as of ${asOfDate}, rep ${reportingDate}, ${destinationText}): ${itemCount} items (AR ${arCount}: ${arForeignTotal} ${currency} / ${arBookTotal} ${bookCurrency}; AP ${apCount}: ${apForeignTotal} ${currency} / ${apBookTotal} ${bookCurrency}).${pendingNote}${truncNote} No PII; add 1112/1122 and bank rates before approval. No auto-post.`;
  }
  // Kept compact so even 12-digit VND balances plus both notes stay well under SUMMARIZE_MAX_CHARS (600).
  const pendingNote = hasPendingProposal ? ' Đang có đề xuất chờ duyệt.' : '';
  const truncNote = truncated ? ' Đã chạm giới hạn đọc.' : '';
  return `Tỷ giá ${currency} (kỳ ${period}, chốt ${reportingDate}, đọc ${asOfDate}, ${destinationText}): ${itemCount} mục (thu ${arCount}: ${arForeignTotal} ${currency}/${arBookTotal} ${bookCurrency}; trả ${apCount}: ${apForeignTotal} ${currency}/${apBookTotal} ${bookCurrency}).${pendingNote}${truncNote} Không PII; bổ sung TK 1112/1122 và tỷ giá NH rồi duyệt. Không tự động ghi sổ.`;
}

async function fetchFxRevaluationCandidateForDispatch(
  ctx: Pick<CommandContext, 'trx' | 'orgId' | 'installed' | 'query' | 'now'>,
  ref: NormalizedTriggerRef,
  actorCtx: AutomationActorContext,
  flowLegalEntityId: string | null,
): Promise<FlowFxRevaluationCandidateShape | null | 'module_disabled'> {
  const { rows: appRows } = await sql<{ enabled: boolean }>`
    SELECT ludy_kernel.org_app_on(${ctx.orgId}::uuid, 'finance') AS enabled`.execute(ctx.trx);
  if (appRows[0]?.enabled !== true) {
    return 'module_disabled';
  }
  if (!ctx.installed('finance')) {
    return 'module_disabled';
  }
  const legalEntityId = ref.ids.legalEntityId ?? ref.recordId;
  if (!legalEntityId || !entityAllowed(legalEntityId, flowLegalEntityId, actorCtx)) {
    return null;
  }
  const entityRow = await ctx.trx
    .selectFrom('ludy_kernel.legal_entity')
    .select('id')
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', legalEntityId)
    .executeTakeFirst();
  if (!entityRow) {
    return null;
  }
  const rawCurrency = typeof ref.scalars.currency === 'string' ? ref.scalars.currency.trim().toUpperCase() : null;
  const currency = rawCurrency !== null && /^[A-Z]{3}$/.test(rawCurrency) ? rawCurrency : null;
  const todayIso = vietnamDateIso(ctx.now);
  const rawPeriod = typeof ref.scalars.period === 'string' ? ref.scalars.period : null;
  const period =
    rawPeriod !== null && /^\d{4}-(0[1-9]|1[0-2])$/.test(rawPeriod)
      ? rawPeriod
      : todayIso.slice(0, 7);
  const bounds = monthEndPeriodBounds(period, todayIso);
  const asOfDate = bounds && bounds.monthEndDate < todayIso ? bounds.monthEndDate : todayIso;
  const lookup = await ctx.query<FlowFxRevaluationCandidateShape[]>(
    'finance.flow.fx_revaluation_candidates_eval',
    {
      legalEntityId,
      period,
      asOfDate,
      limit: 50,
      ...(currency ? { filterCurrency: currency } : {}),
    },
  );
  if (lookup.status !== 'ok') {
    return 'module_disabled';
  }
  const rows = lookup.value;
  if (rows.length === 0) return null;
  if (currency) {
    return rows.find((r) => r.hasData && r.currency === currency) ?? null;
  }
  return rows[0] ?? null;
}

interface FlowDepreciationDueCandidateShape {
  readonly legalEntityId: string;
  readonly hasData: boolean;
  readonly status: 'active' | 'no_data';
  readonly month: string;
  readonly reportingDate: string;
  readonly regime: string;
  readonly currency: string;
  readonly periodLocked: boolean;
  readonly canPrepareProposal: boolean;
  readonly dueCount: number;
  readonly postedCount: number;
  readonly fullyAmortizedCount: number;
  readonly heldBackCount: number;
  readonly fixedAssetDueCount: number;
  readonly prepaidDueCount: number;
  readonly anomalyCount: number;
  readonly blockingAnomalyCount: number;
  readonly warningAnomalyCount: number;
  readonly dueMonthlyCharge: string;
  readonly fixedDueMonthlyCharge: string;
  readonly prepaidDueMonthlyCharge: string;
  readonly postedThisMonthTotal: string;
  readonly closingNbv: string;
  readonly hasAnomalies: boolean;
  readonly needsReview: boolean;
  readonly truncated: boolean;
  readonly runKey: string;
}

function flowDepreciationDueFallbackSummary(
  triggerMap: ReadonlyMap<string, unknown>,
  language: 'vi' | 'en',
): string {
  const month = String(triggerMap.get('depreciation.month') ?? '');
  const reportingDate = String(triggerMap.get('depreciation.reportingDate') ?? '');
  const regime = String(triggerMap.get('depreciation.regime') ?? 'tt133');
  const currency = String(triggerMap.get('depreciation.currency') ?? 'VND');
  const dueCount = Number(triggerMap.get('depreciation.dueCount') ?? 0);
  const fixedAssetDueCount = Number(triggerMap.get('depreciation.fixedAssetDueCount') ?? 0);
  const prepaidDueCount = Number(triggerMap.get('depreciation.prepaidDueCount') ?? 0);
  const heldBackCount = Number(triggerMap.get('depreciation.heldBackCount') ?? 0);
  const blockingAnomalyCount = Number(triggerMap.get('depreciation.blockingAnomalyCount') ?? 0);
  const warningAnomalyCount = Number(triggerMap.get('depreciation.warningAnomalyCount') ?? 0);
  const dueMonthlyCharge = String(triggerMap.get('depreciation.dueMonthlyCharge') ?? '0');
  const fixedDueMonthlyCharge = String(triggerMap.get('depreciation.fixedDueMonthlyCharge') ?? '0');
  const prepaidDueMonthlyCharge = String(triggerMap.get('depreciation.prepaidDueMonthlyCharge') ?? '0');
  const truncated = triggerMap.get('depreciation.truncated') === true;
  if (language === 'en') {
    const anomalyNote =
      blockingAnomalyCount > 0 || warningAnomalyCount > 0
        ? ` Anomalies: ${blockingAnomalyCount} blocking, ${warningAnomalyCount} warning.`
        : '';
    const heldBackNote = heldBackCount > 0 ? ` Held back: ${heldBackCount}.` : '';
    const truncNote = truncated ? ' Scan capped; open Ludy Finance.' : '';
    return `Depreciation ${month} (rep ${reportingDate}, ${regime}): ${dueCount} due (FA ${fixedAssetDueCount}: ${fixedDueMonthlyCharge} ${currency}; prepaid ${prepaidDueCount}: ${prepaidDueMonthlyCharge} ${currency}; total ${dueMonthlyCharge} ${currency}).${anomalyNote}${heldBackNote}${truncNote} No PII; verify in Ludy Finance before approval. No auto-post.`;
  }
  const anomalyNote =
    blockingAnomalyCount > 0 || warningAnomalyCount > 0
      ? ` Cảnh báo: ${blockingAnomalyCount} chặn, ${warningAnomalyCount} lưu ý.`
      : '';
  const heldBackNote = heldBackCount > 0 ? ` Tạm giữ: ${heldBackCount}.` : '';
  const truncNote = truncated ? ' Đã chạm giới hạn đọc.' : '';
  return `Khấu hao ${month} (chốt ${reportingDate}, ${regime}): ${dueCount} mục đến hạn (TSCĐ ${fixedAssetDueCount}: ${fixedDueMonthlyCharge} ${currency}; 242 ${prepaidDueCount}: ${prepaidDueMonthlyCharge} ${currency}; tổng ${dueMonthlyCharge} ${currency}).${anomalyNote}${heldBackNote}${truncNote} Không PII; kiểm tra trước khi duyệt. Không tự động ghi sổ.`;
}

async function fetchDepreciationDueCandidateForDispatch(
  ctx: Pick<CommandContext, 'trx' | 'orgId' | 'installed' | 'query' | 'now'>,
  ref: NormalizedTriggerRef,
  actorCtx: AutomationActorContext,
  flowLegalEntityId: string | null,
): Promise<FlowDepreciationDueCandidateShape | null | 'module_disabled'> {
  const { rows: appRows } = await sql<{ enabled: boolean }>`
    SELECT ludy_kernel.org_app_on(${ctx.orgId}::uuid, 'finance') AS enabled`.execute(ctx.trx);
  if (appRows[0]?.enabled !== true) {
    return 'module_disabled';
  }
  if (!ctx.installed('finance')) {
    return 'module_disabled';
  }
  const legalEntityId = ref.ids.legalEntityId ?? ref.recordId;
  if (!legalEntityId || !entityAllowed(legalEntityId, flowLegalEntityId, actorCtx)) {
    return null;
  }
  const entityRow = await ctx.trx
    .selectFrom('ludy_kernel.legal_entity')
    .select('id')
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', legalEntityId)
    .executeTakeFirst();
  if (!entityRow) {
    return null;
  }
  const todayIso = vietnamDateIso(ctx.now);
  const rawMonth = typeof ref.scalars.month === 'string' ? ref.scalars.month : null;
  const month =
    rawMonth !== null && /^\d{4}-(0[1-9]|1[0-2])$/.test(rawMonth)
      ? rawMonth
      : todayIso.slice(0, 7);
  const lookup = await ctx.query<FlowDepreciationDueCandidateShape[]>(
    'finance.flow.depreciation_due_candidates_eval',
    {
      legalEntityId,
      month,
      limit: 1,
    },
  );
  if (lookup.status !== 'ok') {
    return 'module_disabled';
  }
  const row = lookup.value[0];
  if (!row || !row.hasData) return null;
  return row;
}

interface FlowRecurringSalesDueCandidateShape {
  readonly legalEntityId: string;
  readonly hasData: boolean;
  readonly status: 'active' | 'no_data';
  readonly asOfDate: string;
  readonly period: string;
  readonly horizonDays: number;
  readonly currency: string;
  readonly bucket: 'overdue' | 'failed_runs' | 'due_today' | 'upcoming';
  readonly matchingBuckets?: readonly ('overdue' | 'failed_runs' | 'due_today' | 'upcoming')[];
  readonly activeScheduleCount: number;
  readonly pausedScheduleCount: number;
  readonly endedScheduleCount: number;
  readonly dueTodayCount: number;
  readonly dueWithinHorizonCount: number;
  readonly dueWithinHorizonTotal: string;
  readonly unissuedCount: number;
  readonly unissuedTotal: string;
  readonly overdueCount: number;
  readonly failedRunCount: number;
  readonly needsReview: boolean;
  readonly truncated: boolean;
  readonly runKey: string;
}

function flowRecurringSalesBucketLabel(bucket: string, language: 'vi' | 'en' = 'vi'): string {
  if (language === 'en') {
    if (bucket === 'overdue') return 'overdue unissued drafts';
    if (bucket === 'failed_runs') return 'recent failed runs';
    if (bucket === 'due_today') return 'due today';
    return 'upcoming within horizon';
  }
  if (bucket === 'overdue') return 'nháp quá hạn phát hành';
  if (bucket === 'failed_runs') return 'lần chạy lỗi gần đây';
  if (bucket === 'due_today') return 'đến hạn hôm nay';
  return 'sắp đến hạn';
}

function clampRecurringSalesHorizonDays(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return 14;
  return Math.max(1, Math.min(90, Math.trunc(raw)));
}

function flowRecurringSalesDueFallbackSummary(
  triggerMap: ReadonlyMap<string, unknown>,
  language: 'vi' | 'en',
): string {
  const period = String(triggerMap.get('recurringSales.period') ?? '');
  const asOfDate = String(triggerMap.get('recurringSales.asOfDate') ?? '');
  const horizonDays = Number(triggerMap.get('recurringSales.horizonDays') ?? 14);
  const currency = String(triggerMap.get('recurringSales.currency') ?? 'VND');
  const bucket = String(triggerMap.get('recurringSales.bucket') ?? 'upcoming');
  const bucketLabel = flowRecurringSalesBucketLabel(bucket, language);
  const dueTodayCount = Number(triggerMap.get('recurringSales.dueTodayCount') ?? 0);
  const dueWithinHorizonCount = Number(triggerMap.get('recurringSales.dueWithinHorizonCount') ?? 0);
  const dueWithinHorizonTotal = String(triggerMap.get('recurringSales.dueWithinHorizonTotal') ?? '0');
  const unissuedCount = Number(triggerMap.get('recurringSales.unissuedCount') ?? 0);
  const overdueCount = Number(triggerMap.get('recurringSales.overdueCount') ?? 0);
  const failedRunCount = Number(triggerMap.get('recurringSales.failedRunCount') ?? 0);
  const truncated = triggerMap.get('recurringSales.truncated') === true;
  if (language === 'en') {
    const failedNote = failedRunCount > 0 ? `, ${failedRunCount} failed runs` : '';
    const truncNote = truncated ? ' Scan capped.' : '';
    return `Recurring sales ${period} (${bucketLabel}, as of ${asOfDate}, ${horizonDays}d horizon): ${dueTodayCount} due today, ${dueWithinHorizonCount} in horizon (${dueWithinHorizonTotal} ${currency}), ${unissuedCount} unissued drafts (${overdueCount} overdue)${failedNote}.${truncNote} No PII; review before manual issue. Zero auto-issue or outbound sends.`;
  }
  const failedNote = failedRunCount > 0 ? `, ${failedRunCount} lượt lỗi` : '';
  const truncNote = truncated ? ' Đã chạm giới hạn đọc.' : '';
  return `Hóa đơn bán định kỳ ${period} (${bucketLabel}, chốt ${asOfDate}, ${horizonDays} ngày): ${dueTodayCount} đến hạn hôm nay, ${dueWithinHorizonCount} trong hạn (${dueWithinHorizonTotal} ${currency}), ${unissuedCount} nháp chưa phát hành (${overdueCount} quá hạn)${failedNote}.${truncNote} Không PII; kiểm tra trước khi phát hành thủ công. Không tự phát hành hay gửi ra ngoài.`;
}

async function fetchRecurringSalesDueCandidateForDispatch(
  ctx: Pick<CommandContext, 'trx' | 'orgId' | 'installed' | 'query'>,
  ref: NormalizedTriggerRef,
  actorCtx: AutomationActorContext,
  flowLegalEntityId: string | null,
  triggerConfig: Readonly<Record<string, unknown>>,
): Promise<FlowRecurringSalesDueCandidateShape | null | 'module_disabled'> {
  const { rows: appRows } = await sql<{ enabled: boolean }>`
    SELECT ludy_kernel.org_app_on(${ctx.orgId}::uuid, 'finance') AS enabled`.execute(ctx.trx);
  if (appRows[0]?.enabled !== true) {
    return 'module_disabled';
  }
  if (!ctx.installed('finance')) {
    return 'module_disabled';
  }
  const legalEntityId = ref.ids.legalEntityId ?? ref.recordId;
  if (!legalEntityId || !entityAllowed(legalEntityId, flowLegalEntityId, actorCtx)) {
    return null;
  }
  const entityRow = await ctx.trx
    .selectFrom('ludy_kernel.legal_entity')
    .select('id')
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', legalEntityId)
    .executeTakeFirst();
  if (!entityRow) {
    return null;
  }
  const horizonDays = clampRecurringSalesHorizonDays(triggerConfig.horizonDays);
  const rawBucket = typeof ref.scalars.bucket === 'string' ? ref.scalars.bucket : null;
  const preferredBucket =
    rawBucket === 'overdue' ||
    rawBucket === 'failed_runs' ||
    rawBucket === 'due_today' ||
    rawBucket === 'upcoming'
      ? rawBucket
      : null;
  const lookup = await ctx.query<FlowRecurringSalesDueCandidateShape[]>(
    'finance.flow.recurring_sales_due_candidates_eval',
    {
      legalEntityId,
      horizonDays,
      ...(preferredBucket ? { preferredBucket } : {}),
      limit: 1,
    },
  );
  if (lookup.status !== 'ok') {
    return 'module_disabled';
  }
  const row = lookup.value[0];
  if (!row || !row.hasData) return null;
  return row;
}

interface FlowStockLotExpiringCandidateShape {
  readonly legalEntityId: string;
  readonly hasData: boolean;
  readonly status: 'active' | 'no_data';
  readonly asOfDate: string;
  readonly period: string;
  readonly warnDays: number;
  readonly bucket: 'expired' | 'expiring';
  readonly matchingBuckets?: readonly ('expired' | 'expiring')[];
  readonly bucketRunKeys?: Readonly<Partial<Record<'expired' | 'expiring', string>>>;
  readonly expiredCount: number;
  readonly expiringCount: number;
  readonly totalFlaggedCount: number;
  readonly needsReview: boolean;
  readonly runKey: string;
}

function flowStockLotExpiringBucketLabel(bucket: string, language: 'vi' | 'en' = 'vi'): string {
  if (language === 'en') {
    return bucket === 'expired' ? 'expired lots on hand' : 'expiring soon within warning window';
  }
  return bucket === 'expired' ? 'lô đã hết hạn còn tồn' : 'lô cận hạn trong ngưỡng cảnh báo';
}

function parseOptionalStockLotWarnDays(raw: unknown): number | undefined {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return undefined;
  return Math.max(1, Math.min(STOCK_EXPIRY_WARN_DAYS_MAX, Math.trunc(raw)));
}

function flowStockLotExpiringFallbackSummary(
  triggerMap: ReadonlyMap<string, unknown>,
  language: 'vi' | 'en',
): string {
  const period = String(triggerMap.get('stockLot.period') ?? '');
  const asOfDate = String(triggerMap.get('stockLot.asOfDate') ?? '');
  const warnDays = Number(triggerMap.get('stockLot.warnDays') ?? 30);
  const bucket = String(triggerMap.get('stockLot.bucket') ?? 'expiring');
  const bucketLabel = flowStockLotExpiringBucketLabel(bucket, language);
  const expiredCount = Number(triggerMap.get('stockLot.expiredCount') ?? 0);
  const expiringCount = Number(triggerMap.get('stockLot.expiringCount') ?? 0);
  if (language === 'en') {
    return `FEFO lot expiry review ${period} (${bucketLabel}, as of ${asOfDate}, ${warnDays}d window): ${expiredCount} expired, ${expiringCount} expiring soon. Zero supplier names, lot codes, or internal IDs; review under FEFO. Zero auto-writeoff or stock mutations.`;
  }
  return `Rà soát lô hàng FEFO ${period} (${bucketLabel}, chốt ${asOfDate}, ngưỡng ${warnDays} ngày): ${expiredCount} lô đã hết hạn, ${expiringCount} lô cận hạn. Không nêu tên NCC, mã lô hay ID nội bộ; kiểm tra theo FEFO. Không tự động xuất hủy hay điều chỉnh tồn kho.`;
}

async function fetchStockLotExpiringCandidateForDispatch(
  ctx: Pick<CommandContext, 'trx' | 'orgId' | 'installed' | 'query'>,
  ref: NormalizedTriggerRef,
  actorCtx: AutomationActorContext,
  flowLegalEntityId: string | null,
  triggerConfig: Readonly<Record<string, unknown>>,
): Promise<FlowStockLotExpiringCandidateShape | null | 'module_disabled'> {
  const { rows: appRows } = await sql<{ enabled: boolean }>`
    SELECT ludy_kernel.org_app_on(${ctx.orgId}::uuid, 'finance') AS enabled`.execute(ctx.trx);
  if (appRows[0]?.enabled !== true) {
    return 'module_disabled';
  }
  if (!ctx.installed('finance')) {
    return 'module_disabled';
  }
  const legalEntityId = ref.ids.legalEntityId ?? ref.recordId;
  if (!legalEntityId || !entityAllowed(legalEntityId, flowLegalEntityId, actorCtx)) {
    return null;
  }
  const entityRow = await ctx.trx
    .selectFrom('ludy_kernel.legal_entity')
    .select('id')
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', legalEntityId)
    .executeTakeFirst();
  if (!entityRow) {
    return null;
  }
  const warnDays = parseOptionalStockLotWarnDays(triggerConfig.warnDays);
  const rawBucket = typeof ref.scalars.bucket === 'string' ? ref.scalars.bucket : null;
  const preferredBucket = rawBucket === 'expired' || rawBucket === 'expiring' ? rawBucket : null;
  const lookup = await ctx.query<FlowStockLotExpiringCandidateShape[]>(
    'finance.flow.stock_lot_expiring_candidates_eval',
    {
      legalEntityId,
      ...(warnDays !== undefined ? { warnDays } : {}),
      ...(preferredBucket ? { preferredBucket } : {}),
      limit: 1,
    },
  );
  if (lookup.status !== 'ok') {
    return 'module_disabled';
  }
  const row = lookup.value[0];
  if (!row || !row.hasData) return null;
  return row;
}

interface FlowFctUnassessedDueEntryShape {
  readonly period: string;
  readonly bucket: 'unassessed' | 'draft_assessments' | 'missing_receipt';
  readonly unassessedCount: number;
  readonly unassessedTotalVnd: string;
  readonly draftCount: number;
  readonly postedCount: number;
  readonly voidedCount: number;
  readonly assessmentCount: number;
  readonly assessedBaseVnd: string;
  readonly citAmountVnd: string;
  readonly vatAmountVnd: string;
  readonly totalTaxVnd: string;
  readonly filingLifecycle: 'not_filed' | 'receipt_stored';
  readonly hasReceipt: boolean;
  readonly truncated: boolean;
  readonly runKey: string;
}

interface FlowFctUnassessedDueCandidateShape {
  readonly legalEntityId: string;
  readonly hasData: boolean;
  readonly status: 'active' | 'no_data';
  readonly asOfDate: string;
  readonly period: string;
  readonly currency: string;
  readonly liabilityAccount: string;
  readonly bucket: 'unassessed' | 'draft_assessments' | 'missing_receipt';
  readonly matchingBuckets?: readonly ('unassessed' | 'draft_assessments' | 'missing_receipt')[];
  readonly matchingEntries?: readonly FlowFctUnassessedDueEntryShape[];
  readonly unassessedCount: number;
  readonly unassessedTotalVnd: string;
  readonly draftCount: number;
  readonly postedCount: number;
  readonly voidedCount: number;
  readonly assessmentCount: number;
  readonly assessedBaseVnd: string;
  readonly citAmountVnd: string;
  readonly vatAmountVnd: string;
  readonly totalTaxVnd: string;
  readonly filingLifecycle: 'not_filed' | 'receipt_stored';
  readonly hasReceipt: boolean;
  readonly needsReview: boolean;
  readonly truncated: boolean;
  readonly runKey: string;
}

function flowFctUnassessedBucketLabel(bucket: string, language: 'vi' | 'en' = 'vi'): string {
  if (language === 'en') {
    if (bucket === 'unassessed') return 'unassessed foreign invoices';
    if (bucket === 'draft_assessments') return 'draft assessments awaiting posting';
    return 'missing 01/NTNN filing receipt';
  }
  if (bucket === 'unassessed') return 'hóa đơn ngoại tệ chưa tính thuế';
  if (bucket === 'draft_assessments') return 'bản tính nháp chờ hạch toán';
  return 'thiếu biên lai nộp tờ khai 01/NTNN';
}

function flowFctUnassessedFallbackSummary(
  triggerMap: ReadonlyMap<string, unknown>,
  language: 'vi' | 'en',
): string {
  const period = String(triggerMap.get('fct.period') ?? '');
  const asOfDate = String(triggerMap.get('fct.asOfDate') ?? '');
  const bucket = String(triggerMap.get('fct.bucket') ?? 'unassessed');
  const bucketLabel = flowFctUnassessedBucketLabel(bucket, language);
  const unassessedCount = Number(triggerMap.get('fct.unassessedCount') ?? 0);
  const draftCount = Number(triggerMap.get('fct.draftCount') ?? 0);
  const postedCount = Number(triggerMap.get('fct.postedCount') ?? 0);
  const hasReceipt = triggerMap.get('fct.hasReceipt') === true;
  const truncated = triggerMap.get('fct.truncated') === true;
  const liabilityAccount = String(triggerMap.get('fct.liabilityAccount') ?? '33382');
  if (language === 'en') {
    const receiptText = hasReceipt ? 'receipt stored' : 'missing 01/NTNN receipt';
    const truncNote = truncated ? ' Scan capped.' : '';
    return `FCT 01/NTNN ${period} (${bucketLabel}, as of ${asOfDate}): ${unassessedCount} unassessed, ${draftCount} drafts, ${postedCount} posted (TK ${liabilityAccount}), ${receiptText}.${truncNote} Zero PII or totals; review before manual R3 posting or filing.`;
  }
  const receiptText = hasReceipt ? 'đã lưu biên lai' : 'chưa có biên lai 01/NTNN';
  const truncNote = truncated ? ' Đã chạm giới hạn đọc.' : '';
  return `Thuế nhà thầu 01/NTNN ${period} (${bucketLabel}, chốt ${asOfDate}): ${unassessedCount} chưa tính, ${draftCount} nháp, ${postedCount} đã ghi sổ (TK ${liabilityAccount}), ${receiptText}.${truncNote} Không PII hay số tiền; kiểm tra trước khi trình duyệt TK 33382 hay nộp tờ khai.`;
}

async function fetchFctUnassessedCandidateForDispatch(
  ctx: Pick<CommandContext, 'trx' | 'orgId' | 'installed' | 'query'>,
  ref: NormalizedTriggerRef,
  actorCtx: AutomationActorContext,
  flowLegalEntityId: string | null,
): Promise<FlowFctUnassessedDueCandidateShape | null | 'module_disabled'> {
  const { rows: appRows } = await sql<{ enabled: boolean }>`
    SELECT ludy_kernel.org_app_on(${ctx.orgId}::uuid, 'finance') AS enabled`.execute(ctx.trx);
  if (appRows[0]?.enabled !== true) {
    return 'module_disabled';
  }
  if (!ctx.installed('finance')) {
    return 'module_disabled';
  }
  const legalEntityId = ref.ids.legalEntityId ?? ref.recordId;
  if (!legalEntityId || !entityAllowed(legalEntityId, flowLegalEntityId, actorCtx)) {
    return null;
  }
  const entityRow = await ctx.trx
    .selectFrom('ludy_kernel.legal_entity')
    .select('id')
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', legalEntityId)
    .executeTakeFirst();
  if (!entityRow) {
    return null;
  }
  const rawPeriod = typeof ref.scalars.period === 'string' ? ref.scalars.period : null;
  const period =
    rawPeriod !== null && /^(20[0-9]{2}|2100)-(0[1-9]|1[0-2]|Q[1-4])$/.test(rawPeriod)
      ? rawPeriod
      : null;
  const rawAsOfDate = typeof ref.scalars.asOfDate === 'string' ? ref.scalars.asOfDate : null;
  const asOfDate =
    rawAsOfDate !== null && /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.test(rawAsOfDate)
      ? rawAsOfDate
      : null;
  const rawBucket = typeof ref.scalars.bucket === 'string' ? ref.scalars.bucket : null;
  const preferredBucket =
    rawBucket === 'unassessed' ||
    rawBucket === 'draft_assessments' ||
    rawBucket === 'missing_receipt'
      ? rawBucket
      : null;
  const lookup = await ctx.query<FlowFctUnassessedDueCandidateShape[]>(
    'finance.flow.fct_unassessed_candidates_eval',
    {
      legalEntityId,
      ...(period ? { period } : {}),
      ...(asOfDate ? { asOfDate } : {}),
      ...(preferredBucket ? { preferredBucket } : {}),
      limit: 1,
    },
  );
  if (lookup.status !== 'ok') {
    return 'module_disabled';
  }
  const row = lookup.value[0];
  if (!row || !row.hasData) return null;
  return row;
}

interface FlowMissingInvoicesEntryShape {
  readonly period: string;
  readonly bucket: 'missing' | 'amount_mismatch' | 'period_too_large';
  readonly missingCount: number | null;
  readonly missingTotalVnd: string | null;
  readonly missingForeignCount: number | null;
  readonly missingUnvaluedCount: number | null;
  readonly amountMismatchCount: number | null;
  readonly amountMismatchTotalVnd: string | null;
  readonly amountMismatchForeignCount: number | null;
  readonly inInboxCount: number | null;
  readonly voidInLudyCount: number | null;
  readonly portalInvoiceCount: number | null;
  readonly matchedCount: number | null;
  readonly totalFlaggedCount: number | null;
  readonly hasSkippedRows: boolean;
  readonly truncated: boolean;
  readonly runKey: string;
}

interface FlowMissingInvoicesCandidateShape {
  readonly legalEntityId: string;
  readonly hasData: boolean;
  readonly status: 'active' | 'no_data';
  readonly asOfDate: string;
  readonly period: string;
  readonly currency: string;
  readonly bucket: 'missing' | 'amount_mismatch' | 'period_too_large';
  readonly matchingBuckets?: readonly ('missing' | 'amount_mismatch' | 'period_too_large')[];
  readonly matchingEntries?: readonly FlowMissingInvoicesEntryShape[];
  readonly missingCount: number | null;
  readonly missingTotalVnd: string | null;
  readonly missingForeignCount: number | null;
  readonly missingUnvaluedCount: number | null;
  readonly amountMismatchCount: number | null;
  readonly amountMismatchTotalVnd: string | null;
  readonly amountMismatchForeignCount: number | null;
  readonly inInboxCount: number | null;
  readonly voidInLudyCount: number | null;
  readonly portalInvoiceCount: number | null;
  readonly matchedCount: number | null;
  readonly totalFlaggedCount: number | null;
  readonly hasSkippedRows: boolean;
  readonly needsReview: boolean;
  readonly truncated: boolean;
  readonly runKey: string;
}

function flowMissingInvoicesBucketLabel(bucket: string, language: 'vi' | 'en' = 'vi'): string {
  if (language === 'en') {
    if (bucket === 'period_too_large') return 'period too large to scan automatically';
    return bucket === 'amount_mismatch'
      ? 'purchase invoices with amount mismatch'
      : 'missing purchase invoices';
  }
  if (bucket === 'period_too_large') return 'kỳ quá lớn, cần rà soát thủ công';
  return bucket === 'amount_mismatch'
    ? 'hóa đơn mua vào chênh lệch số tiền'
    : 'hóa đơn mua vào còn thiếu';
}

function flowMissingInvoicesFallbackSummary(
  triggerMap: ReadonlyMap<string, unknown>,
  language: 'vi' | 'en',
): string {
  const period = String(triggerMap.get('missingInvoices.period') ?? '');
  const asOfDate = String(triggerMap.get('missingInvoices.asOfDate') ?? '');
  const bucket = String(triggerMap.get('missingInvoices.bucket') ?? 'missing');
  const bucketLabel = flowMissingInvoicesBucketLabel(bucket, language);
  const missingCount = Number(triggerMap.get('missingInvoices.missingCount') ?? 0);
  const amountMismatchCount = Number(triggerMap.get('missingInvoices.amountMismatchCount') ?? 0);
  const inInboxCount = Number(triggerMap.get('missingInvoices.inInboxCount') ?? 0);
  const matchedCount = Number(triggerMap.get('missingInvoices.matchedCount') ?? 0);
  const portalInvoiceCount = Number(triggerMap.get('missingInvoices.portalInvoiceCount') ?? 0);
  const hasSkippedRows = triggerMap.get('missingInvoices.hasSkippedRows') === true;
  const truncated = triggerMap.get('missingInvoices.truncated') === true;
  if (bucket === 'period_too_large') {
    if (language === 'en') {
      return `Missing/mismatched purchase invoices ${period} (${bucketLabel}, as of ${asOfDate}): period exceeded the automatic reconciliation limit and was skipped. Zero PII or totals; review in Tax Portal Reconciliation before manually approving any email request.`;
    }
    return `Hóa đơn mua vào thiếu/chênh lệch ${period} (${bucketLabel}, chốt ${asOfDate}): kỳ vượt giới hạn đối chiếu tự động nên đã tạm bỏ qua. Không PII hay số tiền; mở Đối chiếu cổng thuế để rà soát thủ công và duyệt trước khi gửi email.`;
  }
  if (language === 'en') {
    const skippedNote = hasSkippedRows ? ' Portal list has skipped rows.' : '';
    const truncNote = truncated ? ' Period scan capped.' : '';
    return `Missing/mismatched purchase invoices ${period} (${bucketLabel}, as of ${asOfDate}): ${missingCount} missing, ${amountMismatchCount} mismatched, ${inInboxCount} in inbox, ${matchedCount}/${portalInvoiceCount} matched.${skippedNote}${truncNote} Zero PII or totals; review in Tax Portal Reconciliation before manually approving any email request.`;
  }
  const skippedNote = hasSkippedRows ? ' Danh sách cổng thuế có dòng bị bỏ qua.' : '';
  const truncNote = truncated ? ' Đã chạm giới hạn đọc.' : '';
  return `Hóa đơn mua vào thiếu/chênh lệch ${period} (${bucketLabel}, chốt ${asOfDate}): ${missingCount} còn thiếu, ${amountMismatchCount} chênh lệch tiền, ${inInboxCount} chờ ở Hộp thư đến, khớp ${matchedCount}/${portalInvoiceCount}.${skippedNote}${truncNote} Không PII hay số tiền; mở Đối chiếu cổng thuế để rà soát và duyệt thủ công trước khi gửi email.`;
}

async function fetchMissingInvoicesCandidateForDispatch(
  ctx: Pick<CommandContext, 'trx' | 'orgId' | 'installed' | 'query'>,
  ref: NormalizedTriggerRef,
  actorCtx: AutomationActorContext,
  flowLegalEntityId: string | null,
): Promise<FlowMissingInvoicesCandidateShape | null | 'module_disabled'> {
  const { rows: appRows } = await sql<{ enabled: boolean }>`
    SELECT ludy_kernel.org_app_on(${ctx.orgId}::uuid, 'finance') AS enabled`.execute(ctx.trx);
  if (appRows[0]?.enabled !== true) {
    return 'module_disabled';
  }
  if (!ctx.installed('finance')) {
    return 'module_disabled';
  }
  const legalEntityId = ref.ids.legalEntityId ?? ref.recordId;
  if (!legalEntityId || !entityAllowed(legalEntityId, flowLegalEntityId, actorCtx)) {
    return null;
  }
  const entityRow = await ctx.trx
    .selectFrom('ludy_kernel.legal_entity')
    .select('id')
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', legalEntityId)
    .executeTakeFirst();
  if (!entityRow) {
    return null;
  }
  const rawPeriod = typeof ref.scalars.period === 'string' ? ref.scalars.period : null;
  const period =
    rawPeriod !== null && /^(20[0-9]{2}|2100)-(0[1-9]|1[0-2]|Q[1-4])$/.test(rawPeriod)
      ? rawPeriod
      : null;
  const rawAsOfDate = typeof ref.scalars.asOfDate === 'string' ? ref.scalars.asOfDate : null;
  const asOfDate =
    rawAsOfDate !== null && /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.test(rawAsOfDate)
      ? rawAsOfDate
      : null;
  const rawBucket = typeof ref.scalars.bucket === 'string' ? ref.scalars.bucket : null;
  const preferredBucket =
    rawBucket === 'missing' || rawBucket === 'amount_mismatch' || rawBucket === 'period_too_large'
      ? rawBucket
      : null;
  const lookup = await ctx.query<FlowMissingInvoicesCandidateShape[]>(
    'finance.flow.missing_invoices_candidates_eval',
    {
      legalEntityId,
      ...(period ? { period } : {}),
      ...(asOfDate ? { asOfDate } : {}),
      ...(preferredBucket ? { preferredBucket } : {}),
      limit: 1,
    },
  );
  if (lookup.status !== 'ok') {
    return 'module_disabled';
  }
  const row = lookup.value[0];
  if (!row || !row.hasData) return null;
  return row;
}

interface FlowDocumentRequestOverdueEntryShape {
  readonly period: string;
  readonly bucket: 'overdue_d8_plus' | 'overdue_d4_7' | 'overdue_d1_3';
  readonly bucketRequestCount: number;
  readonly overdueRequestCount: number;
  readonly bucketD1to3Count: number;
  readonly bucketD4to7Count: number;
  readonly bucketD8PlusCount: number;
  readonly openItemCount: number;
  readonly pendingItemCount: number;
  readonly receivedItemCount: number;
  readonly receivedPendingReviewCount: number;
  readonly reminderDueCount: number;
  readonly hasActiveLinkCount: number;
  readonly channelEmailCount: number;
  readonly channelLinkCount: number;
  readonly channelZaloCopyCount: number;
  readonly maxDaysOverdue: number;
  readonly oldestDueDate: string;
  readonly runKey: string;
}

interface FlowDocumentRequestOverdueCandidateShape {
  readonly legalEntityId: string;
  readonly hasData: boolean;
  readonly status: 'active' | 'no_data';
  readonly asOfDate: string;
  readonly period: string;
  readonly bucket: 'overdue_d8_plus' | 'overdue_d4_7' | 'overdue_d1_3';
  readonly matchingBuckets?: readonly ('overdue_d8_plus' | 'overdue_d4_7' | 'overdue_d1_3')[];
  readonly matchingEntries?: readonly FlowDocumentRequestOverdueEntryShape[];
  readonly bucketRequestCount: number;
  readonly overdueRequestCount: number;
  readonly bucketD1to3Count: number;
  readonly bucketD4to7Count: number;
  readonly bucketD8PlusCount: number;
  readonly openItemCount: number;
  readonly pendingItemCount: number;
  readonly receivedItemCount: number;
  readonly receivedPendingReviewCount: number;
  readonly reminderDueCount: number;
  readonly hasActiveLinkCount: number;
  readonly channelEmailCount: number;
  readonly channelLinkCount: number;
  readonly channelZaloCopyCount: number;
  readonly maxDaysOverdue: number;
  readonly oldestDueDate: string;
  readonly needsReview: boolean;
  readonly runKey: string;
}

function flowDocumentRequestOverdueBucketLabel(
  bucket: string,
  language: 'vi' | 'en' = 'vi',
): string {
  if (language === 'en') {
    if (bucket === 'overdue_d8_plus') return '8+ days overdue';
    if (bucket === 'overdue_d4_7') return '4-7 days overdue';
    return '1-3 days overdue';
  }
  if (bucket === 'overdue_d8_plus') return 'Quá hạn 8+ ngày';
  if (bucket === 'overdue_d4_7') return 'Quá hạn 4-7 ngày';
  return 'Quá hạn 1-3 ngày';
}

function flowDocumentRequestOverdueFallbackSummary(
  triggerMap: ReadonlyMap<string, unknown>,
  language: 'vi' | 'en' = 'vi',
): string {
  const period = String(triggerMap.get('documentRequest.period') ?? '');
  const asOfDate = String(triggerMap.get('documentRequest.asOfDate') ?? '');
  const bucket = String(triggerMap.get('documentRequest.bucket') ?? 'overdue_d1_3');
  const bucketLabel = flowDocumentRequestOverdueBucketLabel(bucket, language);
  const bucketRequestCount = Number(triggerMap.get('documentRequest.bucketRequestCount') ?? 0);
  const overdueRequestCount = Number(triggerMap.get('documentRequest.overdueRequestCount') ?? 0);
  const openItemCount = Number(triggerMap.get('documentRequest.openItemCount') ?? 0);
  const receivedPendingReviewCount = Number(
    triggerMap.get('documentRequest.receivedPendingReviewCount') ?? 0,
  );
  const reminderDueCount = Number(triggerMap.get('documentRequest.reminderDueCount') ?? 0);
  const maxDaysOverdue = Number(triggerMap.get('documentRequest.maxDaysOverdue') ?? 0);
  if (language === 'en') {
    return `Overdue bank-line document requests ${period} (${bucketLabel}, as of ${asOfDate}): ${bucketRequestCount} in bucket (${overdueRequestCount} total overdue), ${openItemCount} open bank lines, ${receivedPendingReviewCount} with uploads awaiting review, ${reminderDueCount} reminder due, max ${maxDaysOverdue} days overdue. Zero recipient names/emails, bank line notes, or UUIDs; open Document Requests to review and manually approve any reminder.`;
  }
  return `Yêu cầu chứng từ sao kê quá hạn ${period} (${bucketLabel}, chốt ${asOfDate}): ${bucketRequestCount} yêu cầu trong nhóm (${overdueRequestCount} tổng quá hạn), ${openItemCount} dòng sao kê đang chờ, ${receivedPendingReviewCount} có tệp chờ duyệt, ${reminderDueCount} đến kỳ nhắc, trễ tối đa ${maxDaysOverdue} ngày. Không nêu tên/email người nhận, ghi chú sao kê hay mã UUID; mở Yêu cầu chứng từ để kiểm tra và duyệt gửi nhắc nhở thủ công.`;
}

async function fetchDocumentRequestOverdueCandidateForDispatch(
  ctx: Pick<CommandContext, 'trx' | 'orgId' | 'installed' | 'query'>,
  ref: NormalizedTriggerRef,
  actorCtx: AutomationActorContext,
  flowLegalEntityId: string | null,
): Promise<FlowDocumentRequestOverdueCandidateShape | null | 'module_disabled'> {
  const { rows: appRows } = await sql<{ enabled: boolean }>`
    SELECT ludy_kernel.org_app_on(${ctx.orgId}::uuid, 'finance') AS enabled`.execute(ctx.trx);
  if (appRows[0]?.enabled !== true) {
    return 'module_disabled';
  }
  if (!ctx.installed('finance')) {
    return 'module_disabled';
  }
  const legalEntityId = ref.ids.legalEntityId ?? ref.recordId;
  if (!legalEntityId || !entityAllowed(legalEntityId, flowLegalEntityId, actorCtx)) {
    return null;
  }
  const entityRow = await ctx.trx
    .selectFrom('ludy_kernel.legal_entity')
    .select('id')
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', legalEntityId)
    .executeTakeFirst();
  if (!entityRow) {
    return null;
  }
  const rawPeriod = typeof ref.scalars.period === 'string' ? ref.scalars.period : null;
  const period =
    rawPeriod !== null && /^(20[0-9]{2}|2100)-(0[1-9]|1[0-2])$/.test(rawPeriod)
      ? rawPeriod
      : null;
  const rawAsOfDate = typeof ref.scalars.asOfDate === 'string' ? ref.scalars.asOfDate : null;
  let asOfDate: string | null = null;
  if (rawAsOfDate !== null && /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.test(rawAsOfDate)) {
    const [y, m, d] = rawAsOfDate.split('-').map(Number) as [number, number, number];
    const parsed = new Date(Date.UTC(y, m - 1, d));
    if (parsed.toISOString().slice(0, 10) === rawAsOfDate) {
      asOfDate = rawAsOfDate;
    }
  }
  const rawBucket = typeof ref.scalars.bucket === 'string' ? ref.scalars.bucket : null;
  const preferredBucket =
    rawBucket === 'overdue_d8_plus' ||
    rawBucket === 'overdue_d4_7' ||
    rawBucket === 'overdue_d1_3'
      ? rawBucket
      : null;
  const lookup = await ctx.query<FlowDocumentRequestOverdueCandidateShape[]>(
    'finance.flow.document_request_overdue_eval',
    {
      legalEntityId,
      ...(period ? { period } : {}),
      ...(asOfDate ? { asOfDate } : {}),
      ...(preferredBucket ? { preferredBucket } : {}),
      limit: 1,
    },
  );
  if (lookup.status !== 'ok') {
    return 'module_disabled';
  }
  const row = lookup.value[0];
  if (!row || !row.hasData) return null;
  return row;
}

interface FlowBalanceConfirmationDisputedEntryShape {
  readonly period: string;
  readonly bucket:
    | 'triage_failed'
    | 'disputed_unhandled_d8_plus'
    | 'triage_pending_stale'
    | 'disputed_unhandled_d4_7';
  readonly bucketRequestCount: number;
  readonly disputedTotalCount: number;
  readonly triageFailedCount: number;
  readonly triagePendingStaleCount: number;
  readonly disputedD4to7Count: number;
  readonly disputedD8PlusCount: number;
  readonly triageCompletedCount: number;
  readonly direction131Count: number;
  readonly direction331Count: number;
  readonly maxDaysDisputed: number;
  readonly oldestRespondedDate: string;
  readonly runKey: string;
}

interface FlowBalanceConfirmationDisputedCandidateShape {
  readonly legalEntityId: string;
  readonly hasData: boolean;
  readonly status: 'active' | 'no_data';
  readonly asOfDate: string;
  readonly period: string;
  readonly bucket:
    | 'triage_failed'
    | 'disputed_unhandled_d8_plus'
    | 'triage_pending_stale'
    | 'disputed_unhandled_d4_7';
  readonly matchingBuckets?: readonly (
    | 'triage_failed'
    | 'disputed_unhandled_d8_plus'
    | 'triage_pending_stale'
    | 'disputed_unhandled_d4_7'
  )[];
  readonly matchingEntries?: readonly FlowBalanceConfirmationDisputedEntryShape[];
  readonly bucketRequestCount: number;
  readonly disputedTotalCount: number;
  readonly triageFailedCount: number;
  readonly triagePendingStaleCount: number;
  readonly disputedD4to7Count: number;
  readonly disputedD8PlusCount: number;
  readonly triageCompletedCount: number;
  readonly direction131Count: number;
  readonly direction331Count: number;
  readonly maxDaysDisputed: number;
  readonly oldestRespondedDate: string;
  readonly needsReview: boolean;
  readonly runKey: string;
}

function flowBalanceConfirmationDisputedBucketLabel(
  bucket: string,
  language: 'vi' | 'en' = 'vi',
): string {
  if (language === 'en') {
    if (bucket === 'triage_failed') return 'Triage failed';
    if (bucket === 'disputed_unhandled_d8_plus') return 'Disputed 8+ days unhandled';
    if (bucket === 'triage_pending_stale') return 'Triage pending >24h';
    return 'Disputed 4-7 days unhandled';
  }
  if (bucket === 'triage_failed') return 'Lỗi phân loại tranh chấp';
  if (bucket === 'disputed_unhandled_d8_plus') return 'Chênh lệch 8+ ngày chưa xử lý';
  if (bucket === 'triage_pending_stale') return 'Chờ phân loại quá 24 giờ';
  return 'Chênh lệch 4-7 ngày chưa xử lý';
}

function flowBalanceConfirmationDisputedFallbackSummary(
  triggerMap: ReadonlyMap<string, unknown>,
  language: 'vi' | 'en' = 'vi',
): string {
  const period = String(triggerMap.get('balanceConfirmation.period') ?? '');
  const asOfDate = String(triggerMap.get('balanceConfirmation.asOfDate') ?? '');
  const bucket = String(triggerMap.get('balanceConfirmation.bucket') ?? 'disputed_unhandled_d4_7');
  const bucketLabel = flowBalanceConfirmationDisputedBucketLabel(bucket, language);
  const bucketRequestCount = Number(triggerMap.get('balanceConfirmation.bucketRequestCount') ?? 0);
  const disputedTotalCount = Number(triggerMap.get('balanceConfirmation.disputedTotalCount') ?? 0);
  const triageFailedCount = Number(triggerMap.get('balanceConfirmation.triageFailedCount') ?? 0);
  const triagePendingStaleCount = Number(
    triggerMap.get('balanceConfirmation.triagePendingStaleCount') ?? 0,
  );
  const disputedD4to7Count = Number(triggerMap.get('balanceConfirmation.disputedD4to7Count') ?? 0);
  const disputedD8PlusCount = Number(triggerMap.get('balanceConfirmation.disputedD8PlusCount') ?? 0);
  const triageCompletedCount = Number(triggerMap.get('balanceConfirmation.triageCompletedCount') ?? 0);
  const direction131Count = Number(triggerMap.get('balanceConfirmation.direction131Count') ?? 0);
  const direction331Count = Number(triggerMap.get('balanceConfirmation.direction331Count') ?? 0);
  const maxDaysDisputed = Number(triggerMap.get('balanceConfirmation.maxDaysDisputed') ?? 0);
  if (language === 'en') {
    return `Disputed balance confirmations ${period} (${bucketLabel}, as of ${asOfDate}): ${bucketRequestCount} in bucket (${disputedTotalCount} total disputed), TK 131: ${direction131Count}, TK 331: ${direction331Count}, triage failed: ${triageFailedCount}, triage pending >24h: ${triagePendingStaleCount}, triage completed: ${triageCompletedCount}, aged 4-7d: ${disputedD4to7Count}, aged 8+d: ${disputedD8PlusCount}, max ${maxDaysDisputed} days disputed. Zero party names, tax codes, responder names, dispute notes, token hashes, or UUIDs; open Balance Confirmations to review and handle manually.`;
  }
  return `Đối chiếu công nợ chênh lệch ${period} (${bucketLabel}, chốt ${asOfDate}): ${bucketRequestCount} yêu cầu trong nhóm (${disputedTotalCount} tổng chênh lệch), TK 131: ${direction131Count}, TK 331: ${direction331Count}, lỗi phân loại: ${triageFailedCount}, chờ phân loại quá 24h: ${triagePendingStaleCount}, đã phân loại: ${triageCompletedCount}, tồn 4-7 ngày: ${disputedD4to7Count}, tồn 8+ ngày: ${disputedD8PlusCount}, tồn tối đa ${maxDaysDisputed} ngày. Không nêu tên đối tác, MST, người phản hồi, ghi chú chênh lệch hay mã UUID; mở Đối chiếu công nợ để rà soát và xử lý thủ công.`;
}

async function fetchBalanceConfirmationDisputedCandidateForDispatch(
  ctx: Pick<CommandContext, 'trx' | 'orgId' | 'installed' | 'query'>,
  ref: NormalizedTriggerRef,
  actorCtx: AutomationActorContext,
  flowLegalEntityId: string | null,
): Promise<FlowBalanceConfirmationDisputedCandidateShape | null | 'module_disabled'> {
  const { rows: appRows } = await sql<{ enabled: boolean }>`
    SELECT ludy_kernel.org_app_on(${ctx.orgId}::uuid, 'finance') AS enabled`.execute(ctx.trx);
  if (appRows[0]?.enabled !== true) {
    return 'module_disabled';
  }
  if (!ctx.installed('finance')) {
    return 'module_disabled';
  }
  const legalEntityId = ref.ids.legalEntityId ?? ref.recordId;
  if (!legalEntityId || !entityAllowed(legalEntityId, flowLegalEntityId, actorCtx)) {
    return null;
  }
  const entityRow = await ctx.trx
    .selectFrom('ludy_kernel.legal_entity')
    .select('id')
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', legalEntityId)
    .executeTakeFirst();
  if (!entityRow) {
    return null;
  }
  const rawPeriod = typeof ref.scalars.period === 'string' ? ref.scalars.period : null;
  const period =
    rawPeriod !== null && /^(20[0-9]{2}|2100)-(0[1-9]|1[0-2])$/.test(rawPeriod)
      ? rawPeriod
      : null;
  const rawAsOfDate = typeof ref.scalars.asOfDate === 'string' ? ref.scalars.asOfDate : null;
  let asOfDate: string | null = null;
  if (rawAsOfDate !== null && /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.test(rawAsOfDate)) {
    const [y, m, d] = rawAsOfDate.split('-').map(Number) as [number, number, number];
    const parsed = new Date(Date.UTC(y, m - 1, d));
    if (parsed.toISOString().slice(0, 10) === rawAsOfDate) {
      asOfDate = rawAsOfDate;
    }
  }
  const rawBucket = typeof ref.scalars.bucket === 'string' ? ref.scalars.bucket : null;
  const preferredBucket =
    rawBucket === 'triage_failed' ||
    rawBucket === 'disputed_unhandled_d8_plus' ||
    rawBucket === 'triage_pending_stale' ||
    rawBucket === 'disputed_unhandled_d4_7'
      ? rawBucket
      : null;
  const lookup = await ctx.query<FlowBalanceConfirmationDisputedCandidateShape[]>(
    'finance.flow.balance_confirmation_disputed_eval',
    {
      legalEntityId,
      ...(period ? { period } : {}),
      ...(asOfDate ? { asOfDate } : {}),
      ...(preferredBucket ? { preferredBucket } : {}),
      limit: 1,
    },
  );
  if (lookup.status !== 'ok') {
    return 'module_disabled';
  }
  const row = lookup.value[0];
  if (!row || !row.hasData) return null;
  return row;
}

interface FlowEinvoiceNoticePendingEntryShape {
  readonly period: string;
  readonly bucket: 'pending_d8_plus' | 'pending_d4_7' | 'pending_d1_3';
  readonly bucketNoticeCount: number;
  readonly pendingTotalCount: number;
  readonly buyerNoticeTodoCount: number;
  readonly buyerNoticeMailLinkedCount: number;
  readonly formTodoCount: number;
  readonly bothTodoCount: number;
  readonly fieldBuyerNameCount: number;
  readonly fieldBuyerAddressCount: number;
  readonly fieldAmountInWordsCount: number;
  readonly bucketD1to3Count: number;
  readonly bucketD4to7Count: number;
  readonly bucketD8PlusCount: number;
  readonly maxDaysPending: number;
  readonly oldestCreatedDate: string;
  readonly runKey: string;
}

interface FlowEinvoiceNoticePendingCandidateShape {
  readonly legalEntityId: string;
  readonly hasData: boolean;
  readonly status: 'active' | 'no_data';
  readonly asOfDate: string;
  readonly period: string;
  readonly bucket: 'pending_d8_plus' | 'pending_d4_7' | 'pending_d1_3';
  readonly matchingBuckets?: readonly ('pending_d8_plus' | 'pending_d4_7' | 'pending_d1_3')[];
  readonly matchingEntries?: readonly FlowEinvoiceNoticePendingEntryShape[];
  readonly bucketNoticeCount: number;
  readonly pendingTotalCount: number;
  readonly buyerNoticeTodoCount: number;
  readonly buyerNoticeMailLinkedCount: number;
  readonly formTodoCount: number;
  readonly bothTodoCount: number;
  readonly fieldBuyerNameCount: number;
  readonly fieldBuyerAddressCount: number;
  readonly fieldAmountInWordsCount: number;
  readonly bucketD1to3Count: number;
  readonly bucketD4to7Count: number;
  readonly bucketD8PlusCount: number;
  readonly maxDaysPending: number;
  readonly oldestCreatedDate: string;
  readonly needsReview: boolean;
  readonly runKey: string;
}

function flowEinvoiceNoticePendingBucketLabel(
  bucket: string,
  language: 'vi' | 'en' = 'vi',
): string {
  if (language === 'en') {
    if (bucket === 'pending_d8_plus') return 'Pending 8+ days';
    if (bucket === 'pending_d4_7') return 'Pending 4-7 days';
    return 'Pending 1-3 days';
  }
  if (bucket === 'pending_d8_plus') return 'Tồn 8+ ngày';
  if (bucket === 'pending_d4_7') return 'Tồn 4-7 ngày';
  return 'Tồn 1-3 ngày';
}

function flowEinvoiceNoticePendingFallbackSummary(
  triggerMap: ReadonlyMap<string, unknown>,
  language: 'vi' | 'en' = 'vi',
): string {
  const period = String(triggerMap.get('einvoiceNotice.period') ?? '');
  const asOfDate = String(triggerMap.get('einvoiceNotice.asOfDate') ?? '');
  const bucket = String(triggerMap.get('einvoiceNotice.bucket') ?? 'pending_d1_3');
  const bucketLabel = flowEinvoiceNoticePendingBucketLabel(bucket, language);
  const bucketNoticeCount = Number(triggerMap.get('einvoiceNotice.bucketNoticeCount') ?? 0);
  const pendingTotalCount = Number(triggerMap.get('einvoiceNotice.pendingTotalCount') ?? 0);
  const buyerNoticeTodoCount = Number(triggerMap.get('einvoiceNotice.buyerNoticeTodoCount') ?? 0);
  const buyerNoticeMailLinkedCount = Number(
    triggerMap.get('einvoiceNotice.buyerNoticeMailLinkedCount') ?? 0,
  );
  const formTodoCount = Number(triggerMap.get('einvoiceNotice.formTodoCount') ?? 0);
  const bothTodoCount = Number(triggerMap.get('einvoiceNotice.bothTodoCount') ?? 0);
  const fieldBuyerNameCount = Number(triggerMap.get('einvoiceNotice.fieldBuyerNameCount') ?? 0);
  const fieldBuyerAddressCount = Number(triggerMap.get('einvoiceNotice.fieldBuyerAddressCount') ?? 0);
  const fieldAmountInWordsCount = Number(triggerMap.get('einvoiceNotice.fieldAmountInWordsCount') ?? 0);
  const bucketD1to3Count = Number(triggerMap.get('einvoiceNotice.bucketD1to3Count') ?? 0);
  const bucketD4to7Count = Number(triggerMap.get('einvoiceNotice.bucketD4to7Count') ?? 0);
  const bucketD8PlusCount = Number(triggerMap.get('einvoiceNotice.bucketD8PlusCount') ?? 0);
  const maxDaysPending = Number(triggerMap.get('einvoiceNotice.maxDaysPending') ?? 0);
  if (language === 'en') {
    return `Pending VN e-invoice 04/SS-HDDT notices ${period} (${bucketLabel}, as of ${asOfDate}): ${bucketNoticeCount} in bucket (${pendingTotalCount} total pending, incl. day-0), buyer notice todo: ${buyerNoticeTodoCount} (${buyerNoticeMailLinkedCount} with linked email), form 04/SS todo: ${formTodoCount}, both todo: ${bothTodoCount}, fields (buyer_name: ${fieldBuyerNameCount}, buyer_address: ${fieldBuyerAddressCount}, amount_in_words: ${fieldAmountInWordsCount}), aging (1-3d: ${bucketD1to3Count}, 4-7d: ${bucketD4to7Count}, 8+d: ${bucketD8PlusCount}), max ${maxDaysPending} days pending. Zero correct_text, party names, invoice numbers, or UUIDs; open E-Invoices to review and complete manually. Zero auto-send or auto-filing.`;
  }
  return `Thông báo sai sót HĐĐT 04/SS-HĐĐT chưa hoàn tất ${period} (${bucketLabel}, chốt ${asOfDate}): ${bucketNoticeCount} thông báo trong nhóm (${pendingTotalCount} tổng đang chờ, gồm cả phát sinh trong ngày), chưa gửi người mua: ${buyerNoticeTodoCount} (${buyerNoticeMailLinkedCount} đã có email liên kết), chưa nộp mẫu 04/SS: ${formTodoCount}, chưa làm cả hai: ${bothTodoCount}, trường lỗi (tên bên mua: ${fieldBuyerNameCount}, địa chỉ bên mua: ${fieldBuyerAddressCount}, số tiền bằng chữ: ${fieldAmountInWordsCount}), tuổi tồn (1-3 ngày: ${bucketD1to3Count}, 4-7 ngày: ${bucketD4to7Count}, 8+ ngày: ${bucketD8PlusCount}), tồn tối đa ${maxDaysPending} ngày. Không nêu correct_text, tên bên mua, số hóa đơn hay mã UUID; mở Hóa đơn điện tử để kiểm tra và thực hiện thủ công. Không tự động gửi hay nộp tờ khai.`;
}

async function fetchEinvoiceNoticePendingCandidateForDispatch(
  ctx: Pick<CommandContext, 'trx' | 'orgId' | 'installed' | 'query'>,
  ref: NormalizedTriggerRef,
  actorCtx: AutomationActorContext,
  flowLegalEntityId: string | null,
): Promise<FlowEinvoiceNoticePendingCandidateShape | null | 'module_disabled'> {
  const { rows: appRows } = await sql<{ enabled: boolean }>`
    SELECT ludy_kernel.org_app_on(${ctx.orgId}::uuid, 'finance') AS enabled`.execute(ctx.trx);
  if (appRows[0]?.enabled !== true) {
    return 'module_disabled';
  }
  if (!ctx.installed('finance')) {
    return 'module_disabled';
  }
  // VN-only gating: skip global localization pack orgs before querying einvoice_notice.
  const { rows: tenantRows } = await sql<{ localization_pack: string | null }>`
    SELECT localization_pack FROM ludy_kernel.tenant WHERE org_id = ${ctx.orgId}::uuid`.execute(ctx.trx);
  if ((tenantRows[0]?.localization_pack ?? 'vn').trim().toLowerCase() === 'global') {
    return null;
  }
  const legalEntityId = ref.ids.legalEntityId ?? ref.recordId;
  if (!legalEntityId || !entityAllowed(legalEntityId, flowLegalEntityId, actorCtx)) {
    return null;
  }
  const entityRow = await ctx.trx
    .selectFrom('ludy_kernel.legal_entity')
    .select('id')
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', legalEntityId)
    .executeTakeFirst();
  if (!entityRow) {
    return null;
  }
  const rawPeriod = typeof ref.scalars.period === 'string' ? ref.scalars.period : null;
  const period =
    rawPeriod !== null && /^(20[0-9]{2}|2100)-(0[1-9]|1[0-2])$/.test(rawPeriod)
      ? rawPeriod
      : null;
  const rawAsOfDate = typeof ref.scalars.asOfDate === 'string' ? ref.scalars.asOfDate : null;
  let asOfDate: string | null = null;
  if (rawAsOfDate !== null && /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.test(rawAsOfDate)) {
    const [y, m, d] = rawAsOfDate.split('-').map(Number) as [number, number, number];
    const parsed = new Date(Date.UTC(y, m - 1, d));
    if (parsed.toISOString().slice(0, 10) === rawAsOfDate) {
      asOfDate = rawAsOfDate;
    }
  }
  const rawBucket = typeof ref.scalars.bucket === 'string' ? ref.scalars.bucket : null;
  const preferredBucket =
    rawBucket === 'pending_d8_plus' ||
    rawBucket === 'pending_d4_7' ||
    rawBucket === 'pending_d1_3'
      ? rawBucket
      : null;
  const lookup = await ctx.query<FlowEinvoiceNoticePendingCandidateShape[]>(
    'finance.flow.einvoice_notice_pending_eval',
    {
      legalEntityId,
      ...(period ? { period } : {}),
      ...(asOfDate ? { asOfDate } : {}),
      ...(preferredBucket ? { preferredBucket } : {}),
      limit: 1,
    },
  );
  if (lookup.status !== 'ok') {
    return 'module_disabled';
  }
  const row = lookup.value[0];
  if (!row || !row.hasData) return null;
  return row;
}

interface FlowMisaAmisPushAttentionEntryShape {
  readonly period: string;
  readonly bucket:
    | 'ambiguous_over_3d'
    | 'sent_over_24h'
    | 'failed_or_refused'
    | 'stuck_queued_or_sending';
  readonly bucketPushCount: number;
  readonly attentionTotalCount: number;
  readonly ambiguousOver3dCount: number;
  readonly sentOver24hCount: number;
  readonly failedOrRefusedCount: number;
  readonly failedCount: number;
  readonly refusedCount: number;
  readonly stuckQueuedOrSendingCount: number;
  readonly stuckQueuedCount: number;
  readonly stuckSendingCount: number;
  readonly cashVoucherCount: number;
  readonly purchaseDocumentCount: number;
  readonly salesDocumentCount: number;
  readonly maxDaysPending: number;
  readonly oldestPendingDate: string;
  readonly runKey: string;
}

interface FlowMisaAmisPushAttentionCandidateShape {
  readonly legalEntityId: string;
  readonly hasData: boolean;
  readonly status: 'active' | 'no_data';
  readonly asOfDate: string;
  readonly period: string;
  readonly bucket:
    | 'ambiguous_over_3d'
    | 'sent_over_24h'
    | 'failed_or_refused'
    | 'stuck_queued_or_sending';
  readonly matchingBuckets?: readonly (
    | 'ambiguous_over_3d'
    | 'sent_over_24h'
    | 'failed_or_refused'
    | 'stuck_queued_or_sending'
  )[];
  readonly matchingEntries?: readonly FlowMisaAmisPushAttentionEntryShape[];
  readonly bucketPushCount: number;
  readonly attentionTotalCount: number;
  readonly ambiguousOver3dCount: number;
  readonly sentOver24hCount: number;
  readonly failedOrRefusedCount: number;
  readonly failedCount: number;
  readonly refusedCount: number;
  readonly stuckQueuedOrSendingCount: number;
  readonly stuckQueuedCount: number;
  readonly stuckSendingCount: number;
  readonly cashVoucherCount: number;
  readonly purchaseDocumentCount: number;
  readonly salesDocumentCount: number;
  readonly maxDaysPending: number;
  readonly oldestPendingDate: string;
  readonly needsReview: boolean;
  readonly runKey: string;
}

function flowMisaAmisPushAttentionBucketLabel(
  bucket: string,
  language: 'vi' | 'en' = 'vi',
): string {
  if (language === 'en') {
    if (bucket === 'ambiguous_over_3d') return 'Ambiguous >3 days';
    if (bucket === 'sent_over_24h') return 'Sent >24h without answer';
    if (bucket === 'failed_or_refused') return 'Failed or refused';
    return 'Stuck queued or sending';
  }
  if (bucket === 'ambiguous_over_3d') return 'Không rõ kết quả quá 3 ngày';
  if (bucket === 'sent_over_24h') return 'Đã gửi quá 24 giờ chưa có phản hồi';
  if (bucket === 'failed_or_refused') return 'Lỗi hoặc bị từ chối';
  return 'Kẹt hàng đợi hoặc đang gửi';
}

function flowMisaAmisPushAttentionFallbackSummary(
  triggerMap: ReadonlyMap<string, unknown>,
  language: 'vi' | 'en' = 'vi',
): string {
  const period = String(triggerMap.get('misaAmisPush.period') ?? '');
  const asOfDate = String(triggerMap.get('misaAmisPush.asOfDate') ?? '');
  const bucket = String(triggerMap.get('misaAmisPush.bucket') ?? 'stuck_queued_or_sending');
  const bucketLabel = flowMisaAmisPushAttentionBucketLabel(bucket, language);
  const bucketPushCount = Number(triggerMap.get('misaAmisPush.bucketPushCount') ?? 0);
  const attentionTotalCount = Number(triggerMap.get('misaAmisPush.attentionTotalCount') ?? 0);
  const ambiguousOver3dCount = Number(triggerMap.get('misaAmisPush.ambiguousOver3dCount') ?? 0);
  const sentOver24hCount = Number(triggerMap.get('misaAmisPush.sentOver24hCount') ?? 0);
  const failedCount = Number(triggerMap.get('misaAmisPush.failedCount') ?? 0);
  const refusedCount = Number(triggerMap.get('misaAmisPush.refusedCount') ?? 0);
  const stuckQueuedCount = Number(triggerMap.get('misaAmisPush.stuckQueuedCount') ?? 0);
  const stuckSendingCount = Number(triggerMap.get('misaAmisPush.stuckSendingCount') ?? 0);
  const cashVoucherCount = Number(triggerMap.get('misaAmisPush.cashVoucherCount') ?? 0);
  const purchaseDocumentCount = Number(triggerMap.get('misaAmisPush.purchaseDocumentCount') ?? 0);
  const salesDocumentCount = Number(triggerMap.get('misaAmisPush.salesDocumentCount') ?? 0);
  const maxDaysPending = Number(triggerMap.get('misaAmisPush.maxDaysPending') ?? 0);
  if (language === 'en') {
    return `MISA AMIS push attention ${period} (${bucketLabel}, as of ${asOfDate}): ${bucketPushCount} in bucket (${attentionTotalCount} total needing attention), ambiguous >3d: ${ambiguousOver3dCount}, sent >24h: ${sentOver24hCount}, failed: ${failedCount}, refused: ${refusedCount}, stuck queued: ${stuckQueuedCount}, stuck sending: ${stuckSendingCount}, cash vouchers: ${cashVoucherCount}, purchase docs: ${purchaseDocumentCount}, sales docs: ${salesDocumentCount}, max ${maxDaysPending} days pending. Zero reason text, org_refid/org_refno, party names, amounts, or row UUIDs; check AMIS manually before re-pushing.`;
  }
  return `Đồng bộ MISA AMIS cần rà soát ${period} (${bucketLabel}, chốt ${asOfDate}): ${bucketPushCount} lượt trong nhóm (${attentionTotalCount} tổng cần rà soát), không rõ >3 ngày: ${ambiguousOver3dCount}, đã gửi >24 giờ: ${sentOver24hCount}, lỗi: ${failedCount}, bị từ chối: ${refusedCount}, kẹt hàng đợi: ${stuckQueuedCount}, kẹt đang gửi: ${stuckSendingCount}, phiếu thu/chi: ${cashVoucherCount}, chứng từ mua: ${purchaseDocumentCount}, chứng từ bán: ${salesDocumentCount}, tồn tối đa ${maxDaysPending} ngày. Không nêu lý do lỗi, org_refid/org_refno, tên đối tác, số tiền hay mã UUID; kiểm tra trên AMIS trước khi đẩy lại.`;
}

async function fetchMisaAmisPushAttentionCandidateForDispatch(
  ctx: Pick<CommandContext, 'trx' | 'orgId' | 'installed' | 'query'>,
  ref: NormalizedTriggerRef,
  actorCtx: AutomationActorContext,
  flowLegalEntityId: string | null,
): Promise<FlowMisaAmisPushAttentionCandidateShape | null | 'module_disabled'> {
  const { rows: appRows } = await sql<{ enabled: boolean }>`
    SELECT ludy_kernel.org_app_on(${ctx.orgId}::uuid, 'finance') AS enabled`.execute(ctx.trx);
  if (appRows[0]?.enabled !== true) {
    return 'module_disabled';
  }
  if (!ctx.installed('finance')) {
    return 'module_disabled';
  }
  const legalEntityId = ref.ids.legalEntityId ?? ref.recordId;
  if (!legalEntityId || !entityAllowed(legalEntityId, flowLegalEntityId, actorCtx)) {
    return null;
  }
  const entityRow = await ctx.trx
    .selectFrom('ludy_kernel.legal_entity')
    .select('id')
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', legalEntityId)
    .executeTakeFirst();
  if (!entityRow) {
    return null;
  }
  const rawPeriod = typeof ref.scalars.period === 'string' ? ref.scalars.period : null;
  const period =
    rawPeriod !== null && /^(20[0-9]{2}|2100)-(0[1-9]|1[0-2])$/.test(rawPeriod)
      ? rawPeriod
      : null;
  const rawAsOfDate = typeof ref.scalars.asOfDate === 'string' ? ref.scalars.asOfDate : null;
  let asOfDate: string | null = null;
  if (rawAsOfDate !== null && /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.test(rawAsOfDate)) {
    const [y, m, d] = rawAsOfDate.split('-').map(Number) as [number, number, number];
    const parsed = new Date(Date.UTC(y, m - 1, d));
    if (parsed.toISOString().slice(0, 10) === rawAsOfDate) {
      asOfDate = rawAsOfDate;
    }
  }
  const rawBucket = typeof ref.scalars.bucket === 'string' ? ref.scalars.bucket : null;
  const preferredBucket =
    rawBucket === 'ambiguous_over_3d' ||
    rawBucket === 'sent_over_24h' ||
    rawBucket === 'failed_or_refused' ||
    rawBucket === 'stuck_queued_or_sending'
      ? rawBucket
      : null;
  const lookup = await ctx.query<FlowMisaAmisPushAttentionCandidateShape[]>(
    'finance.flow.misa_amis_push_attention_eval',
    {
      legalEntityId,
      ...(period ? { period } : {}),
      ...(asOfDate ? { asOfDate } : {}),
      ...(preferredBucket ? { preferredBucket } : {}),
      limit: 1,
    },
  );
  if (lookup.status !== 'ok') {
    return 'module_disabled';
  }
  const row = lookup.value[0];
  if (!row || !row.hasData) return null;
  return row;
}

interface FlowBankFeedSyncAttentionEntryShape {
  readonly period: string;
  readonly bucket:
    | 'action_required'
    | 'transient_failure'
    | 'stale_or_never_synced';
  readonly bucketAccountCount: number;
  readonly attentionTotalCount: number;
  readonly actionRequiredCount: number;
  readonly connectionInactiveCount: number;
  readonly credentialsCount: number;
  readonly clockCount: number;
  readonly configCount: number;
  readonly badPageCount: number;
  readonly tooManyLinesCount: number;
  readonly transientFailureCount: number;
  readonly rateLimitedCount: number;
  readonly upstreamCount: number;
  readonly staleOrNeverSyncedCount: number;
  readonly staleSyncedCount: number;
  readonly neverSyncedCount: number;
  readonly maxDaysStale: number;
  readonly oldestPendingDate: string;
  readonly runKey: string;
}

interface FlowBankFeedSyncAttentionCandidateShape {
  readonly legalEntityId: string;
  readonly hasData: boolean;
  readonly status: 'active' | 'no_data';
  readonly asOfDate: string;
  readonly period: string;
  readonly bucket:
    | 'action_required'
    | 'transient_failure'
    | 'stale_or_never_synced';
  readonly matchingBuckets?: readonly (
    | 'action_required'
    | 'transient_failure'
    | 'stale_or_never_synced'
  )[];
  readonly matchingEntries?: readonly FlowBankFeedSyncAttentionEntryShape[];
  readonly bucketAccountCount: number;
  readonly attentionTotalCount: number;
  readonly actionRequiredCount: number;
  readonly connectionInactiveCount: number;
  readonly credentialsCount: number;
  readonly clockCount: number;
  readonly configCount: number;
  readonly badPageCount: number;
  readonly tooManyLinesCount: number;
  readonly transientFailureCount: number;
  readonly rateLimitedCount: number;
  readonly upstreamCount: number;
  readonly staleOrNeverSyncedCount: number;
  readonly staleSyncedCount: number;
  readonly neverSyncedCount: number;
  readonly maxDaysStale: number;
  readonly oldestPendingDate: string;
  readonly needsReview: boolean;
  readonly runKey: string;
}

function flowBankFeedSyncAttentionBucketLabel(
  bucket: string,
  language: 'vi' | 'en' = 'vi',
): string {
  if (language === 'en') {
    if (bucket === 'action_required') return 'Action required';
    if (bucket === 'transient_failure') return 'Transient failure';
    return 'Stale or never synced';
  }
  if (bucket === 'action_required') return 'Cần xử lý ngay';
  if (bucket === 'transient_failure') return 'Gián đoạn tạm thời';
  return 'Chậm hoặc chưa đồng bộ';
}

function flowBankFeedSyncAttentionFallbackSummary(
  triggerMap: ReadonlyMap<string, unknown>,
  language: 'vi' | 'en' = 'vi',
): string {
  const period = String(triggerMap.get('bankFeed.period') ?? '');
  const asOfDate = String(triggerMap.get('bankFeed.asOfDate') ?? '');
  const bucket = String(triggerMap.get('bankFeed.bucket') ?? 'stale_or_never_synced');
  const bucketLabel = flowBankFeedSyncAttentionBucketLabel(bucket, language);
  const bucketAccountCount = Number(triggerMap.get('bankFeed.bucketAccountCount') ?? 0);
  const attentionTotalCount = Number(triggerMap.get('bankFeed.attentionTotalCount') ?? 0);
  const connectionInactiveCount = Number(triggerMap.get('bankFeed.connectionInactiveCount') ?? 0);
  const credentialsCount = Number(triggerMap.get('bankFeed.credentialsCount') ?? 0);
  const clockCount = Number(triggerMap.get('bankFeed.clockCount') ?? 0);
  const configCount = Number(triggerMap.get('bankFeed.configCount') ?? 0);
  const badPageCount = Number(triggerMap.get('bankFeed.badPageCount') ?? 0);
  const tooManyLinesCount = Number(triggerMap.get('bankFeed.tooManyLinesCount') ?? 0);
  const rateLimitedCount = Number(triggerMap.get('bankFeed.rateLimitedCount') ?? 0);
  const upstreamCount = Number(triggerMap.get('bankFeed.upstreamCount') ?? 0);
  const staleSyncedCount = Number(triggerMap.get('bankFeed.staleSyncedCount') ?? 0);
  const neverSyncedCount = Number(triggerMap.get('bankFeed.neverSyncedCount') ?? 0);
  const maxDaysStale = Number(triggerMap.get('bankFeed.maxDaysStale') ?? 0);
  if (language === 'en') {
    return `Bank feed sync attention ${period} (${bucketLabel}, as of ${asOfDate}): ${bucketAccountCount} in bucket (${attentionTotalCount} total needing attention), inactive connection: ${connectionInactiveCount}, credentials: ${credentialsCount}, clock: ${clockCount}, config: ${configCount}, bad_page: ${badPageCount}, too_many_lines: ${tooManyLinesCount}, rate_limited: ${rateLimitedCount}, upstream: ${upstreamCount}, stale synced: ${staleSyncedCount}, never synced: ${neverSyncedCount}, max ${maxDaysStale} days stale. Zero bank_account, external_account_id, account_number, or UUIDs; owner or admin must reconnect credentials manually.`;
  }
  return `Nguồn sao kê ngân hàng cần rà soát ${period} (${bucketLabel}, chốt ${asOfDate}): ${bucketAccountCount} tài khoản trong nhóm (${attentionTotalCount} tổng cần rà soát), kết nối hết hạn/lỗi: ${connectionInactiveCount}, lỗi xác thực: ${credentialsCount}, lệch đồng hồ: ${clockCount}, lỗi cấu hình: ${configCount}, lỗi đọc trang: ${badPageCount}, vượt số dòng: ${tooManyLinesCount}, giới hạn tần suất: ${rateLimitedCount}, lỗi phía ngân hàng: ${upstreamCount}, chậm đồng bộ: ${staleSyncedCount}, chưa từng đồng bộ: ${neverSyncedCount}, tồn tối đa ${maxDaysStale} ngày. Không nêu số tài khoản, mã kết nối hay mã UUID; chủ sở hữu hoặc quản trị viên tự kết nối lại thông tin xác thực.`;
}

async function fetchBankFeedSyncAttentionCandidateForDispatch(
  ctx: Pick<CommandContext, 'trx' | 'orgId' | 'installed' | 'query'>,
  ref: NormalizedTriggerRef,
  actorCtx: AutomationActorContext,
  flowLegalEntityId: string | null,
): Promise<FlowBankFeedSyncAttentionCandidateShape | null | 'module_disabled'> {
  const { rows: appRows } = await sql<{ enabled: boolean }>`
    SELECT ludy_kernel.org_app_on(${ctx.orgId}::uuid, 'finance') AS enabled`.execute(ctx.trx);
  if (appRows[0]?.enabled !== true) {
    return 'module_disabled';
  }
  if (!ctx.installed('finance')) {
    return 'module_disabled';
  }
  const legalEntityId = ref.ids.legalEntityId ?? ref.recordId;
  if (!legalEntityId || !entityAllowed(legalEntityId, flowLegalEntityId, actorCtx)) {
    return null;
  }
  const entityRow = await ctx.trx
    .selectFrom('ludy_kernel.legal_entity')
    .select('id')
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', legalEntityId)
    .executeTakeFirst();
  if (!entityRow) {
    return null;
  }
  const rawPeriod = typeof ref.scalars.period === 'string' ? ref.scalars.period : null;
  const period =
    rawPeriod !== null && /^(20[0-9]{2}|2100)-(0[1-9]|1[0-2])$/.test(rawPeriod)
      ? rawPeriod
      : null;
  const rawAsOfDate = typeof ref.scalars.asOfDate === 'string' ? ref.scalars.asOfDate : null;
  let asOfDate: string | null = null;
  if (rawAsOfDate !== null && /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.test(rawAsOfDate)) {
    const [y, m, d] = rawAsOfDate.split('-').map(Number) as [number, number, number];
    const parsed = new Date(Date.UTC(y, m - 1, d));
    if (parsed.toISOString().slice(0, 10) === rawAsOfDate) {
      asOfDate = rawAsOfDate;
    }
  }
  const rawBucket = typeof ref.scalars.bucket === 'string' ? ref.scalars.bucket : null;
  const preferredBucket =
    rawBucket === 'action_required' ||
    rawBucket === 'transient_failure' ||
    rawBucket === 'stale_or_never_synced'
      ? rawBucket
      : null;
  const lookup = await ctx.query<FlowBankFeedSyncAttentionCandidateShape[]>(
    'finance.flow.bank_feed_sync_attention_eval',
    {
      legalEntityId,
      ...(period ? { period } : {}),
      ...(asOfDate ? { asOfDate } : {}),
      ...(preferredBucket ? { preferredBucket } : {}),
      limit: 1,
    },
  );
  if (lookup.status !== 'ok') {
    return 'module_disabled';
  }
  const row = lookup.value[0];
  if (!row || !row.hasData) return null;
  return row;
}

interface FlowEinvoiceDraftHealthEntryShape {
  readonly period: string;
  readonly bucket:
    | 'failed_or_rejected'
    | 'stuck_submitting_or_pending'
    | 'issued_missing_files';
  readonly bucketDraftCount: number;
  readonly attentionTotalCount: number;
  readonly failedOrRejectedCount: number;
  readonly failedCount: number;
  readonly rejectedCount: number;
  readonly releasedWithErrorCount: number;
  readonly stuckSubmittingOrPendingCount: number;
  readonly stuckSubmittingCount: number;
  readonly stuckPendingCount: number;
  readonly issuedMissingFilesCount: number;
  readonly missingXmlCount: number;
  readonly missingPdfCount: number;
  readonly maxDaysPending: number;
  readonly oldestPendingDate: string;
  readonly runKey: string;
}

interface FlowEinvoiceDraftHealthCandidateShape {
  readonly legalEntityId: string;
  readonly hasData: boolean;
  readonly status: 'active' | 'no_data';
  readonly asOfDate: string;
  readonly period: string;
  readonly bucket:
    | 'failed_or_rejected'
    | 'stuck_submitting_or_pending'
    | 'issued_missing_files';
  readonly matchingBuckets?: readonly (
    | 'failed_or_rejected'
    | 'stuck_submitting_or_pending'
    | 'issued_missing_files'
  )[];
  readonly matchingEntries?: readonly FlowEinvoiceDraftHealthEntryShape[];
  readonly bucketDraftCount: number;
  readonly attentionTotalCount: number;
  readonly failedOrRejectedCount: number;
  readonly failedCount: number;
  readonly rejectedCount: number;
  readonly releasedWithErrorCount: number;
  readonly stuckSubmittingOrPendingCount: number;
  readonly stuckSubmittingCount: number;
  readonly stuckPendingCount: number;
  readonly issuedMissingFilesCount: number;
  readonly missingXmlCount: number;
  readonly missingPdfCount: number;
  readonly maxDaysPending: number;
  readonly oldestPendingDate: string;
  readonly needsReview: boolean;
  readonly runKey: string;
}

function flowEinvoiceDraftHealthBucketLabel(
  bucket: string,
  language: 'vi' | 'en' = 'vi',
): string {
  if (language === 'en') {
    if (bucket === 'failed_or_rejected') return 'Failed, rejected, or released with error';
    if (bucket === 'stuck_submitting_or_pending') return 'Stuck submitting or pending >30m';
    return 'Issued >6h missing signed XML';
  }
  if (bucket === 'failed_or_rejected') return 'Lỗi, từ chối hoặc trả về kèm mã lỗi';
  if (bucket === 'stuck_submitting_or_pending') return 'Kẹt gửi hoặc chờ quá 30 phút';
  return 'Đã phát hành quá 6 giờ thiếu XML đã ký';
}

function flowEinvoiceDraftHealthFallbackSummary(
  triggerMap: ReadonlyMap<string, unknown>,
  language: 'vi' | 'en' = 'vi',
): string {
  const period = String(triggerMap.get('einvoiceDraft.period') ?? '');
  const asOfDate = String(triggerMap.get('einvoiceDraft.asOfDate') ?? '');
  const bucket = String(triggerMap.get('einvoiceDraft.bucket') ?? 'issued_missing_files');
  const bucketLabel = flowEinvoiceDraftHealthBucketLabel(bucket, language);
  const bucketDraftCount = Number(triggerMap.get('einvoiceDraft.bucketDraftCount') ?? 0);
  const attentionTotalCount = Number(triggerMap.get('einvoiceDraft.attentionTotalCount') ?? 0);
  const failedCount = Number(triggerMap.get('einvoiceDraft.failedCount') ?? 0);
  const rejectedCount = Number(triggerMap.get('einvoiceDraft.rejectedCount') ?? 0);
  const releasedWithErrorCount = Number(
    triggerMap.get('einvoiceDraft.releasedWithErrorCount') ?? 0,
  );
  const stuckSubmittingCount = Number(triggerMap.get('einvoiceDraft.stuckSubmittingCount') ?? 0);
  const stuckPendingCount = Number(triggerMap.get('einvoiceDraft.stuckPendingCount') ?? 0);
  const issuedMissingFilesCount = Number(
    triggerMap.get('einvoiceDraft.issuedMissingFilesCount') ?? 0,
  );
  const missingXmlCount = Number(triggerMap.get('einvoiceDraft.missingXmlCount') ?? 0);
  const missingPdfCount = Number(triggerMap.get('einvoiceDraft.missingPdfCount') ?? 0);
  const maxDaysPending = Number(triggerMap.get('einvoiceDraft.maxDaysPending') ?? 0);
  if (language === 'en') {
    return `VN sales e-invoice health ${period} (${bucketLabel}, as of ${asOfDate}): ${bucketDraftCount} in bucket (${attentionTotalCount} total needing attention), failed: ${failedCount}, rejected: ${rejectedCount}, released with error: ${releasedWithErrorCount}, stuck submitting: ${stuckSubmittingCount}, stuck pending: ${stuckPendingCount}, issued missing files: ${issuedMissingFilesCount} (missing XML: ${missingXmlCount}, missing PDF: ${missingPdfCount}), oldest pending ${maxDaysPending} day(s). Zero tax codes, buyer names/emails, amounts, error codes, or UUIDs included. Manual review required; zero auto-issue or auto-retry.`;
  }
  return `Tình trạng HĐĐT bán ra (VN) kỳ ${period} (${bucketLabel}, đến ${asOfDate}): ${bucketDraftCount} hóa đơn trong nhóm (tổng ${attentionTotalCount} cần rà soát), lỗi: ${failedCount}, từ chối: ${rejectedCount}, nháp trả về kèm mã lỗi: ${releasedWithErrorCount}, kẹt đang gửi: ${stuckSubmittingCount}, kẹt chờ: ${stuckPendingCount}, đã phát hành thiếu tệp: ${issuedMissingFilesCount} (thiếu XML: ${missingXmlCount}, thiếu PDF: ${missingPdfCount}), lâu nhất ${maxDaysPending} ngày. Không nêu MST, tên/email người mua, số tiền, mã lỗi chi tiết hay UUID. Cần kế toán kiểm tra thủ công; không tự động phát hành hay thử lại.`;
}

async function fetchEinvoiceDraftHealthCandidateForDispatch(
  ctx: Pick<CommandContext, 'trx' | 'orgId' | 'installed' | 'query'>,
  ref: NormalizedTriggerRef,
  actorCtx: AutomationActorContext,
  flowLegalEntityId: string | null,
): Promise<FlowEinvoiceDraftHealthCandidateShape | null | 'module_disabled'> {
  const { rows: appRows } = await sql<{ enabled: boolean }>`
    SELECT ludy_kernel.org_app_on(${ctx.orgId}::uuid, 'finance') AS enabled`.execute(ctx.trx);
  if (appRows[0]?.enabled !== true) {
    return 'module_disabled';
  }
  if (!ctx.installed('finance')) {
    return 'module_disabled';
  }
  const legalEntityId = ref.ids.legalEntityId ?? ref.recordId;
  if (!legalEntityId || !entityAllowed(legalEntityId, flowLegalEntityId, actorCtx)) {
    return null;
  }
  const entityRow = await ctx.trx
    .selectFrom('ludy_kernel.legal_entity')
    .select('id')
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', legalEntityId)
    .executeTakeFirst();
  if (!entityRow) {
    return null;
  }
  const rawPeriod = typeof ref.scalars.period === 'string' ? ref.scalars.period : null;
  const period =
    rawPeriod !== null && /^(20[0-9]{2}|2100)-(0[1-9]|1[0-2])$/.test(rawPeriod)
      ? rawPeriod
      : null;
  const rawAsOfDate = typeof ref.scalars.asOfDate === 'string' ? ref.scalars.asOfDate : null;
  let asOfDate: string | null = null;
  if (rawAsOfDate !== null && /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.test(rawAsOfDate)) {
    const [y, m, d] = rawAsOfDate.split('-').map(Number) as [number, number, number];
    const parsed = new Date(Date.UTC(y, m - 1, d));
    if (parsed.toISOString().slice(0, 10) === rawAsOfDate) {
      asOfDate = rawAsOfDate;
    }
  }
  const rawBucket = typeof ref.scalars.bucket === 'string' ? ref.scalars.bucket : null;
  const preferredBucket =
    rawBucket === 'failed_or_rejected' ||
    rawBucket === 'stuck_submitting_or_pending' ||
    rawBucket === 'issued_missing_files'
      ? rawBucket
      : null;
  const lookup = await ctx.query<FlowEinvoiceDraftHealthCandidateShape[]>(
    'finance.flow.einvoice_draft_health_eval',
    {
      legalEntityId,
      ...(period ? { period } : {}),
      ...(asOfDate ? { asOfDate } : {}),
      ...(preferredBucket ? { preferredBucket } : {}),
      limit: 1,
    },
  );
  if (lookup.status !== 'ok') {
    return 'module_disabled';
  }
  const row = lookup.value[0];
  if (!row || !row.hasData) return null;
  return row;
}

interface FlowStockCountDraftOverdueEntryShape {
  readonly period: string;
  readonly bucket:
    | 'overdue_30d'
    | 'overdue_14d'
    | 'overdue_7d'
    | 'prior_month_draft';
  readonly bucketDraftCount: number;
  readonly attentionTotalCount: number;
  readonly overdue30dCount: number;
  readonly overdue14dCount: number;
  readonly overdue7dCount: number;
  readonly priorMonthDraftCount: number;
  readonly priorMonthTotalCount: number;
  readonly closedMonthDraftCount: number;
  readonly maxDaysOld: number;
  readonly oldestCountDate: string;
  readonly runKey: string;
}

interface FlowStockCountDraftOverdueCandidateShape {
  readonly legalEntityId: string;
  readonly hasData: boolean;
  readonly status: 'active' | 'no_data';
  readonly asOfDate: string;
  readonly period: string;
  readonly bucket:
    | 'overdue_30d'
    | 'overdue_14d'
    | 'overdue_7d'
    | 'prior_month_draft';
  readonly matchingBuckets?: readonly (
    | 'overdue_30d'
    | 'overdue_14d'
    | 'overdue_7d'
    | 'prior_month_draft'
  )[];
  readonly matchingEntries?: readonly FlowStockCountDraftOverdueEntryShape[];
  readonly bucketDraftCount: number;
  readonly attentionTotalCount: number;
  readonly overdue30dCount: number;
  readonly overdue14dCount: number;
  readonly overdue7dCount: number;
  readonly priorMonthDraftCount: number;
  readonly priorMonthTotalCount: number;
  readonly closedMonthDraftCount: number;
  readonly maxDaysOld: number;
  readonly oldestCountDate: string;
  readonly needsReview: boolean;
  readonly runKey: string;
}

function flowStockCountDraftOverdueBucketLabel(
  bucket: string,
  language: 'vi' | 'en' = 'vi',
): string {
  if (language === 'en') {
    if (bucket === 'overdue_30d') return 'Overdue >= 30 days';
    if (bucket === 'overdue_14d') return 'Overdue 14-29 days';
    if (bucket === 'overdue_7d') return 'Overdue 7-13 days';
    return 'Prior month draft';
  }
  if (bucket === 'overdue_30d') return 'Quá hạn từ 30 ngày';
  if (bucket === 'overdue_14d') return 'Quá hạn 14-29 ngày';
  if (bucket === 'overdue_7d') return 'Quá hạn 7-13 ngày';
  return 'Bản nháp tháng trước';
}

function flowStockCountDraftOverdueFallbackSummary(
  triggerMap: ReadonlyMap<string, unknown>,
  language: 'vi' | 'en' = 'vi',
): string {
  const period = String(triggerMap.get('stockCount.period') ?? '');
  const asOfDate = String(triggerMap.get('stockCount.asOfDate') ?? '');
  const bucket = String(triggerMap.get('stockCount.bucket') ?? 'prior_month_draft');
  const bucketLabel = flowStockCountDraftOverdueBucketLabel(bucket, language);
  const bucketDraftCount = Number(triggerMap.get('stockCount.bucketDraftCount') ?? 0);
  const attentionTotalCount = Number(triggerMap.get('stockCount.attentionTotalCount') ?? 0);
  const overdue30dCount = Number(triggerMap.get('stockCount.overdue30dCount') ?? 0);
  const overdue14dCount = Number(triggerMap.get('stockCount.overdue14dCount') ?? 0);
  const overdue7dCount = Number(triggerMap.get('stockCount.overdue7dCount') ?? 0);
  const priorMonthDraftCount = Number(triggerMap.get('stockCount.priorMonthDraftCount') ?? 0);
  const priorMonthTotalCount = Number(triggerMap.get('stockCount.priorMonthTotalCount') ?? 0);
  const closedMonthDraftCount = Number(triggerMap.get('stockCount.closedMonthDraftCount') ?? 0);
  const maxDaysOld = Number(triggerMap.get('stockCount.maxDaysOld') ?? 0);
  if (language === 'en') {
    return `Overdue draft stock counts ${period} (${bucketLabel}, as of ${asOfDate}): ${bucketDraftCount} in bucket (${attentionTotalCount} total overdue), >=30d: ${overdue30dCount}, 14-29d: ${overdue14dCount}, 7-13d: ${overdue7dCount}, prior-month <7d: ${priorMonthDraftCount}, total from prior months: ${priorMonthTotalCount}, in closed stock periods: ${closedMonthDraftCount}, oldest ${maxDaysOld} day(s). Zero notes, amounts, item names, or UUIDs included. Manual review required; zero auto-confirm, auto-cancel, or JE posting.`;
  }
  return `Phiếu kiểm kê kho nháp quá hạn kỳ ${period} (${bucketLabel}, đến ${asOfDate}): ${bucketDraftCount} phiếu trong nhóm (tổng ${attentionTotalCount} phiếu quá hạn), từ 30 ngày: ${overdue30dCount}, 14-29 ngày: ${overdue14dCount}, 7-13 ngày: ${overdue7dCount}, tháng trước dưới 7 ngày: ${priorMonthDraftCount}, tổng thuộc tháng trước: ${priorMonthTotalCount}, thuộc kỳ kho đã khóa: ${closedMonthDraftCount}, lâu nhất ${maxDaysOld} ngày. Không nêu ghi chú, tên hàng hóa, số tiền hay UUID. Cần kế toán kiểm tra thủ công; không tự động xác nhận, hủy hay ghi bút toán.`;
}

async function fetchStockCountDraftOverdueCandidateForDispatch(
  ctx: Pick<CommandContext, 'trx' | 'orgId' | 'installed' | 'query'>,
  ref: NormalizedTriggerRef,
  actorCtx: AutomationActorContext,
  flowLegalEntityId: string | null,
): Promise<FlowStockCountDraftOverdueCandidateShape | null | 'module_disabled'> {
  const { rows: appRows } = await sql<{ enabled: boolean }>`
    SELECT ludy_kernel.org_app_on(${ctx.orgId}::uuid, 'finance') AS enabled`.execute(ctx.trx);
  if (appRows[0]?.enabled !== true) {
    return 'module_disabled';
  }
  if (!ctx.installed('finance')) {
    return 'module_disabled';
  }
  const legalEntityId = ref.ids.legalEntityId ?? ref.recordId;
  if (!legalEntityId || !entityAllowed(legalEntityId, flowLegalEntityId, actorCtx)) {
    return null;
  }
  const entityRow = await ctx.trx
    .selectFrom('ludy_kernel.legal_entity')
    .select('id')
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', legalEntityId)
    .executeTakeFirst();
  if (!entityRow) {
    return null;
  }
  const rawPeriod = typeof ref.scalars.period === 'string' ? ref.scalars.period : null;
  const period =
    rawPeriod !== null && /^(20[0-9]{2}|2100)-(0[1-9]|1[0-2])$/.test(rawPeriod)
      ? rawPeriod
      : null;
  const rawAsOfDate = typeof ref.scalars.asOfDate === 'string' ? ref.scalars.asOfDate : null;
  let asOfDate: string | null = null;
  if (rawAsOfDate !== null && /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.test(rawAsOfDate)) {
    const [y, m, d] = rawAsOfDate.split('-').map(Number) as [number, number, number];
    const parsed = new Date(Date.UTC(y, m - 1, d));
    if (parsed.toISOString().slice(0, 10) === rawAsOfDate) {
      asOfDate = rawAsOfDate;
    }
  }
  const rawBucket = typeof ref.scalars.bucket === 'string' ? ref.scalars.bucket : null;
  const preferredBucket =
    rawBucket === 'overdue_30d' ||
    rawBucket === 'overdue_14d' ||
    rawBucket === 'overdue_7d' ||
    rawBucket === 'prior_month_draft'
      ? rawBucket
      : null;
  const lookup = await ctx.query<FlowStockCountDraftOverdueCandidateShape[]>(
    'finance.flow.stock_count_draft_overdue_eval',
    {
      legalEntityId,
      ...(period ? { period } : {}),
      ...(asOfDate ? { asOfDate } : {}),
      ...(preferredBucket ? { preferredBucket } : {}),
      limit: 1,
    },
  );
  if (lookup.status !== 'ok') {
    return 'module_disabled';
  }
  const row = lookup.value[0];
  if (!row || !row.hasData) return null;
  return row;
}

interface FlowDisbursementBatchAttentionEntryShape {
  readonly period: string;
  readonly bucket:
    | 'ambiguous'
    | 'failed'
    | 'partial'
    | 'stuck_queued_or_submitting';
  readonly bucketBatchCount: number;
  readonly bucketTotalVnd: string;
  readonly attentionTotalCount: number;
  readonly attentionTotalVnd: string;
  readonly ambiguousCount: number;
  readonly ambiguousTotalVnd: string;
  readonly failedCount: number;
  readonly failedTotalVnd: string;
  readonly partialCount: number;
  readonly partialTotalVnd: string;
  readonly stuckQueuedCount: number;
  readonly stuckSubmittingCount: number;
  readonly stuckTotalCount: number;
  readonly stuckTotalVnd: string;
  readonly maxHoursWaiting: number;
  readonly oldestBatchDate: string;
  readonly runKey: string;
}

interface FlowDisbursementBatchAttentionCandidateShape {
  readonly legalEntityId: string;
  readonly hasData: boolean;
  readonly status: 'active' | 'no_data';
  readonly asOfDate: string;
  readonly period: string;
  readonly bucket:
    | 'ambiguous'
    | 'failed'
    | 'partial'
    | 'stuck_queued_or_submitting';
  readonly matchingBuckets?: readonly (
    | 'ambiguous'
    | 'failed'
    | 'partial'
    | 'stuck_queued_or_submitting'
  )[];
  readonly matchingEntries?: readonly FlowDisbursementBatchAttentionEntryShape[];
  readonly bucketBatchCount: number;
  readonly bucketTotalVnd: string;
  readonly attentionTotalCount: number;
  readonly attentionTotalVnd: string;
  readonly ambiguousCount: number;
  readonly ambiguousTotalVnd: string;
  readonly failedCount: number;
  readonly failedTotalVnd: string;
  readonly partialCount: number;
  readonly partialTotalVnd: string;
  readonly stuckQueuedCount: number;
  readonly stuckSubmittingCount: number;
  readonly stuckTotalCount: number;
  readonly stuckTotalVnd: string;
  readonly maxHoursWaiting: number;
  readonly oldestBatchDate: string;
  readonly needsReview: boolean;
  readonly runKey: string;
}

function flowDisbursementBatchAttentionBucketLabel(
  bucket: string,
  language: 'vi' | 'en' = 'vi',
): string {
  if (language === 'en') {
    if (bucket === 'ambiguous') return 'Ambiguous outcome';
    if (bucket === 'failed') return 'Failed batch';
    if (bucket === 'partial') return 'Partial batch';
    return 'Stuck queued/submitting';
  }
  if (bucket === 'ambiguous') return 'Trạng thái mơ hồ';
  if (bucket === 'failed') return 'Lô thất bại';
  if (bucket === 'partial') return 'Hoàn tất một phần';
  return 'Kẹt chờ gửi/đang gửi';
}

function flowDisbursementBatchAttentionFallbackSummary(
  triggerMap: ReadonlyMap<string, unknown>,
  language: 'vi' | 'en' = 'vi',
): string {
  const period = String(triggerMap.get('disbursementBatch.period') ?? '');
  const asOfDate = String(triggerMap.get('disbursementBatch.asOfDate') ?? '');
  const bucket = String(triggerMap.get('disbursementBatch.bucket') ?? 'ambiguous');
  const bucketLabel = flowDisbursementBatchAttentionBucketLabel(bucket, language);
  const bucketBatchCount = Number(triggerMap.get('disbursementBatch.bucketBatchCount') ?? 0);
  const bucketTotalVnd = String(triggerMap.get('disbursementBatch.bucketTotalVnd') ?? '0');
  const attentionTotalCount = Number(triggerMap.get('disbursementBatch.attentionTotalCount') ?? 0);
  const attentionTotalVnd = String(triggerMap.get('disbursementBatch.attentionTotalVnd') ?? '0');
  const ambiguousCount = Number(triggerMap.get('disbursementBatch.ambiguousCount') ?? 0);
  const failedCount = Number(triggerMap.get('disbursementBatch.failedCount') ?? 0);
  const partialCount = Number(triggerMap.get('disbursementBatch.partialCount') ?? 0);
  const stuckQueuedCount = Number(triggerMap.get('disbursementBatch.stuckQueuedCount') ?? 0);
  const stuckSubmittingCount = Number(triggerMap.get('disbursementBatch.stuckSubmittingCount') ?? 0);
  const maxHoursWaiting = Number(triggerMap.get('disbursementBatch.maxHoursWaiting') ?? 0);
  if (language === 'en') {
    return `Disbursement batches needing attention ${period} (${bucketLabel}, as of ${asOfDate}): ${bucketBatchCount} batch(es) / ${bucketTotalVnd} VND at risk in bucket (${attentionTotalCount} total / ${attentionTotalVnd} VND unresolved or stuck), ambiguous: ${ambiguousCount}, failed: ${failedCount}, partial: ${partialCount}, stuck queued: ${stuckQueuedCount}, stuck submitting: ${stuckSubmittingCount}, oldest waiting ${maxHoursWaiting} hour(s). Zero vendor names, bank accounts, references, error text, or UUIDs included. Manual review required; zero auto-dispatch, auto-cancel, or JE posting.`;
  }
  return `Lô chi hộ cần chú ý kỳ ${period} (${bucketLabel}, đến ${asOfDate}): ${bucketBatchCount} lô / ${bucketTotalVnd} VND chưa xử lý trong nhóm (tổng ${attentionTotalCount} lô / ${attentionTotalVnd} VND chưa xử lý hoặc bị kẹt), mơ hồ: ${ambiguousCount}, thất bại: ${failedCount}, một phần: ${partialCount}, kẹt chờ gửi: ${stuckQueuedCount}, kẹt đang gửi: ${stuckSubmittingCount}, chờ lâu nhất ${maxHoursWaiting} giờ. Không nêu tên nhà cung cấp, số tài khoản, mã tham chiếu, lý do lỗi hay UUID. Cần kế toán kiểm tra thủ công; không tự động gửi lại, hủy hay ghi bút toán.`;
}

async function fetchDisbursementBatchAttentionCandidateForDispatch(
  ctx: Pick<CommandContext, 'trx' | 'orgId' | 'installed' | 'query'>,
  ref: NormalizedTriggerRef,
  actorCtx: AutomationActorContext,
  flowLegalEntityId: string | null,
): Promise<FlowDisbursementBatchAttentionCandidateShape | null | 'module_disabled'> {
  if (actorCtx.role !== 'owner' && actorCtx.role !== 'admin') {
    return null;
  }
  const { rows: appRows } = await sql<{ enabled: boolean }>`
    SELECT ludy_kernel.org_app_on(${ctx.orgId}::uuid, 'finance') AS enabled`.execute(ctx.trx);
  if (appRows[0]?.enabled !== true) {
    return 'module_disabled';
  }
  if (!ctx.installed('finance')) {
    return 'module_disabled';
  }
  const legalEntityId = ref.ids.legalEntityId ?? ref.recordId;
  if (!legalEntityId || !entityAllowed(legalEntityId, flowLegalEntityId, actorCtx)) {
    return null;
  }
  const entityRow = await ctx.trx
    .selectFrom('ludy_kernel.legal_entity')
    .select('id')
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', legalEntityId)
    .executeTakeFirst();
  if (!entityRow) {
    return null;
  }
  const rawPeriod = typeof ref.scalars.period === 'string' ? ref.scalars.period : null;
  const period =
    rawPeriod !== null && /^(20[0-9]{2}|2100)-(0[1-9]|1[0-2])$/.test(rawPeriod)
      ? rawPeriod
      : null;
  const rawAsOfDate = typeof ref.scalars.asOfDate === 'string' ? ref.scalars.asOfDate : null;
  let asOfDate: string | null = null;
  if (rawAsOfDate !== null && /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.test(rawAsOfDate)) {
    const [y, m, d] = rawAsOfDate.split('-').map(Number) as [number, number, number];
    const parsed = new Date(Date.UTC(y, m - 1, d));
    if (parsed.toISOString().slice(0, 10) === rawAsOfDate) {
      asOfDate = rawAsOfDate;
    }
  }
  const rawBucket = typeof ref.scalars.bucket === 'string' ? ref.scalars.bucket : null;
  const preferredBucket =
    rawBucket === 'ambiguous' ||
    rawBucket === 'failed' ||
    rawBucket === 'partial' ||
    rawBucket === 'stuck_queued_or_submitting'
      ? rawBucket
      : null;
  const lookup = await ctx.query<FlowDisbursementBatchAttentionCandidateShape[]>(
    'finance.flow.disbursement_batch_attention_eval',
    {
      legalEntityId,
      ...(period ? { period } : {}),
      ...(asOfDate ? { asOfDate } : {}),
      ...(preferredBucket ? { preferredBucket } : {}),
      limit: 1,
    },
  );
  if (lookup.status !== 'ok') {
    return 'module_disabled';
  }
  const row = lookup.value[0];
  if (!row || !row.hasData) return null;
  return row;
}

interface FlowSealCertExpiringCandidateShape {
  readonly hasData: boolean;
  readonly status: 'active';
  readonly asOfDate: string;
  readonly period: string;
  readonly mode: 'pkcs12' | 'csc';
  readonly expiryStatus: 'expiring_soon' | 'expired';
  readonly daysUntilExpiry: number;
  readonly bucket: 'expired' | 'd7' | 'd14' | 'd30';
  readonly expiredCount: number;
  readonly expiringSoonCount: number;
  readonly sevenDayCount: number;
  readonly fourteenDayCount: number;
  readonly thirtyDayCount: number;
  readonly needsReview: boolean;
  readonly runKey: string;
}

function flowSealCertExpiryBucketLabel(
  bucket: string,
  language: 'vi' | 'en' = 'vi',
): string {
  if (language === 'en') {
    if (bucket === 'expired') return 'Expired';
    if (bucket === 'd7') return 'Expiring in <= 7 days';
    if (bucket === 'd14') return 'Expiring in <= 14 days';
    return 'Expiring in <= 30 days';
  }
  if (bucket === 'expired') return 'Đã hết hạn';
  if (bucket === 'd7') return 'Sắp hết hạn (<= 7 ngày)';
  if (bucket === 'd14') return 'Sắp hết hạn (<= 14 ngày)';
  return 'Sắp hết hạn (<= 30 ngày)';
}

function flowSealCertExpiringFallbackSummary(
  triggerMap: ReadonlyMap<string, unknown>,
  language: 'vi' | 'en' = 'vi',
): string {
  const period = String(triggerMap.get('sealCert.period') ?? '');
  const asOfDate = String(triggerMap.get('sealCert.asOfDate') ?? '');
  const mode = String(triggerMap.get('sealCert.mode') ?? 'pkcs12');
  const expiryStatus = String(triggerMap.get('sealCert.expiryStatus') ?? 'expiring_soon');
  const daysUntilExpiry = Number(triggerMap.get('sealCert.daysUntilExpiry') ?? 0);
  const bucket = String(triggerMap.get('sealCert.bucket') ?? 'd30');
  const bucketLabel = flowSealCertExpiryBucketLabel(bucket, language);
  const modeLabel = mode === 'csc' ? 'CSC Cloud HSM' : 'PKCS#12';
  if (language === 'en') {
    const statusText =
      expiryStatus === 'expired'
        ? 'has expired'
        : `expires in ${daysUntilExpiry} day(s)`;
    return `BYO PDF seal certificate review ${period} (${bucketLabel}, as of ${asOfDate}): ${modeLabel} certificate ${statusText}. Self-signed $0 default is unaffected. Zero serials, subjects, issuers, labels, CSC URLs, or credentials included; open eSign Settings to renew with owner/admin MFA step-up.`;
  }
  const statusText =
    expiryStatus === 'expired'
      ? 'đã hết hạn'
      : `còn ${daysUntilExpiry} ngày nữa hết hạn`;
  return `Rà soát chứng thư niêm phong PDF (BYO) kỳ ${period} (${bucketLabel}, chốt ${asOfDate}): chứng thư ${modeLabel} ${statusText}. Chế độ tự ký 0đ mặc định không bị ảnh hưởng. Không nêu serial, subject, issuer, nhãn, URL CSC hay thông tin khóa bí mật; mở Cài đặt eSign để gia hạn bằng quyền chủ sở hữu/quản trị viên kèm MFA.`;
}

async function fetchSealCertExpiringCandidateForDispatch(
  ctx: Pick<CommandContext, 'trx' | 'orgId' | 'installed' | 'query'>,
  ref: NormalizedTriggerRef,
  actorCtx: AutomationActorContext,
  flowLegalEntityId: string | null,
): Promise<FlowSealCertExpiringCandidateShape | null | 'module_disabled'> {
  const { rows: appRows } = await sql<{ enabled: boolean }>`
    SELECT ludy_kernel.org_app_on(${ctx.orgId}::uuid, 'sign') AS enabled`.execute(ctx.trx);
  if (appRows[0]?.enabled !== true) {
    return 'module_disabled';
  }
  if (!ctx.installed('sign')) {
    return 'module_disabled';
  }
  if (
    flowLegalEntityId !== null ||
    !actorCtx.wholeOrg ||
    !actorCtx.activeMember ||
    !actorCtx.accountActive ||
    (actorCtx.role !== 'owner' && actorCtx.role !== 'admin')
  ) {
    return null;
  }
  const rawPeriod = typeof ref.scalars.period === 'string' ? ref.scalars.period : null;
  const period =
    rawPeriod !== null && /^(20[0-9]{2}|2100)-(0[1-9]|1[0-2])$/.test(rawPeriod)
      ? rawPeriod
      : null;
  const rawBucket = typeof ref.scalars.bucket === 'string' ? ref.scalars.bucket : null;
  const preferredBucket =
    rawBucket === 'expired' || rawBucket === 'd7' || rawBucket === 'd14' || rawBucket === 'd30'
      ? rawBucket
      : null;
  // Evaluate against live DB clock (pg_catalog.now()) matching evaluateFlowScheduleCandidates;
  // never truncate live dispatch to 00:00:00Z from caller asOfDate or threshold-day alerts skew across buckets.
  const lookup = await ctx.query<FlowSealCertExpiringCandidateShape | null>(
    'sign.flow.seal_cert_expiring_eval',
    {
      ...(period ? { period } : {}),
      ...(preferredBucket ? { preferredBucket } : {}),
    },
  );
  if (lookup.status !== 'ok') {
    return 'module_disabled';
  }
  const row = lookup.value;
  if (!row || !row.hasData) return null;
  return row;
}

interface FlowScheduledSendMissedEntryShape {
  readonly asOfDate: string;
  readonly period: string;
  readonly bucket: 'd7_plus' | 'h72_168' | 'h24_72' | 'failed_recent';
  readonly totalAffectedCount: number;
  readonly missedCount: number;
  readonly stuckOverdueCount: number;
  readonly missedFailedCount: number;
  readonly failedOtherCount: number;
  readonly oldestAgeHours: number;
  readonly lt24hCount: number;
  readonly h24_72Count: number;
  readonly d3_7Count: number;
  readonly d7PlusCount: number;
  readonly truncated: boolean;
  readonly needsReview: boolean;
  readonly runKey: string;
}

interface FlowScheduledSendMissedCandidateShape {
  readonly hasData: boolean;
  readonly status: 'active';
  readonly asOfDate: string;
  readonly period: string;
  readonly bucket: 'd7_plus' | 'h72_168' | 'h24_72' | 'failed_recent';
  readonly matchingBuckets?: readonly ('d7_plus' | 'h72_168' | 'h24_72' | 'failed_recent')[];
  readonly matchingEntries?: readonly FlowScheduledSendMissedEntryShape[];
  readonly totalAffectedCount: number;
  readonly missedCount: number;
  readonly stuckOverdueCount: number;
  readonly missedFailedCount: number;
  readonly failedOtherCount: number;
  readonly oldestAgeHours: number;
  readonly lt24hCount: number;
  readonly h24_72Count: number;
  readonly d3_7Count: number;
  readonly d7PlusCount: number;
  readonly truncated: boolean;
  readonly needsReview: boolean;
  readonly runKey: string;
}

function flowScheduledSendMissedBucketLabel(
  bucket: string,
  language: 'vi' | 'en' = 'vi',
): string {
  if (language === 'en') {
    if (bucket === 'd7_plus') return 'Missed >= 7 days';
    if (bucket === 'h72_168') return 'Missed 3-7 days';
    if (bucket === 'h24_72') return 'Missed 24-72 hours';
    return 'Recent failure (< 24h)';
  }
  if (bucket === 'd7_plus') return 'Quá hạn >= 7 ngày';
  if (bucket === 'h72_168') return 'Quá hạn 3-7 ngày';
  if (bucket === 'h24_72') return 'Quá hạn 24-72 giờ';
  return 'Thất bại gần đây (< 24 giờ)';
}

function flowScheduledSendMissedFallbackSummary(
  triggerMap: ReadonlyMap<string, unknown>,
  language: 'vi' | 'en' = 'vi',
): string {
  const period = String(triggerMap.get('scheduledSend.period') ?? '');
  const asOfDate = String(triggerMap.get('scheduledSend.asOfDate') ?? '');
  const bucket = String(triggerMap.get('scheduledSend.bucket') ?? 'failed_recent');
  const bucketLabel = flowScheduledSendMissedBucketLabel(bucket, language);
  const totalAffected = Number(triggerMap.get('scheduledSend.totalAffectedCount') ?? 0);
  const missedCount = Number(triggerMap.get('scheduledSend.missedCount') ?? 0);
  const stuckOverdue = Number(triggerMap.get('scheduledSend.stuckOverdueCount') ?? 0);
  const missedFailed = Number(triggerMap.get('scheduledSend.missedFailedCount') ?? 0);
  const failedOther = Number(triggerMap.get('scheduledSend.failedOtherCount') ?? 0);
  const oldestAgeHours = Number(triggerMap.get('scheduledSend.oldestAgeHours') ?? 0);
  const lt24h = Number(triggerMap.get('scheduledSend.lt24hCount') ?? 0);
  const h24_72 = Number(triggerMap.get('scheduledSend.h24_72Count') ?? 0);
  const d3_7 = Number(triggerMap.get('scheduledSend.d3_7Count') ?? 0);
  const d7Plus = Number(triggerMap.get('scheduledSend.d7PlusCount') ?? 0);
  const truncated = Boolean(triggerMap.get('scheduledSend.truncated'));
  if (language === 'en') {
    const truncNote = truncated ? ' Results truncated at scan limit.' : '';
    return `eSign scheduled send review ${period} (${bucketLabel}, as of ${asOfDate}): ${totalAffected} non-confidential draft(s) need attention (${missedCount} missed: ${stuckOverdue} stuck overdue, ${missedFailed} missed event; ${failedOther} other failure; oldest ${oldestAgeHours}h). Age buckets: <24h=${lt24h}, 24-72h=${h24_72}, 3-7d=${d3_7}, >=7d=${d7Plus}.${truncNote} Excludes hr_contract, meeting_minutes, and retained_org_visible=false envelopes. Zero titles, emails, or IDs included. Human reviews and manually resends or reschedules; zero auto-send.`;
  }
  const truncNote = truncated ? ' Kết quả đã bị cắt tại giới hạn quét.' : '';
  return `Rà soát lịch gửi hồ sơ eSign kỳ ${period} (${bucketLabel}, chốt ${asOfDate}): ${totalAffected} hồ sơ nháp không mật cần kiểm tra (${missedCount} bị lỡ: ${stuckOverdue} kẹt quá hạn, ${missedFailed} sự kiện bỏ lỡ; ${failedOther} lỗi khác; lâu nhất ${oldestAgeHours} giờ). Nhóm tuổi: <24h=${lt24h}, 24-72h=${h24_72}, 3-7d=${d3_7}, >=7d=${d7Plus}.${truncNote} Đã loại trừ hr_contract, meeting_minutes và hồ sơ retained_org_visible=false. Không nêu tiêu đề, email hay ID. Người dùng duyệt và tự gửi lại hoặc hẹn giờ lại; hệ thống không tự động gửi.`;
}

async function fetchScheduledSendMissedCandidateForDispatch(
  ctx: Pick<CommandContext, 'trx' | 'orgId' | 'installed' | 'query'>,
  ref: NormalizedTriggerRef,
  actorCtx: AutomationActorContext,
  flowLegalEntityId: string | null,
): Promise<FlowScheduledSendMissedCandidateShape | null | 'module_disabled'> {
  const { rows: appRows } = await sql<{ enabled: boolean }>`
    SELECT ludy_kernel.org_app_on(${ctx.orgId}::uuid, 'sign') AS enabled`.execute(ctx.trx);
  if (appRows[0]?.enabled !== true) {
    return 'module_disabled';
  }
  if (!ctx.installed('sign')) {
    return 'module_disabled';
  }
  if (
    flowLegalEntityId !== null ||
    !actorCtx.wholeOrg ||
    !actorCtx.activeMember ||
    !actorCtx.accountActive ||
    (actorCtx.role !== 'owner' && actorCtx.role !== 'admin')
  ) {
    return null;
  }
  const rawPeriod = typeof ref.scalars.period === 'string' ? ref.scalars.period : null;
  const period =
    rawPeriod !== null && /^(20[0-9]{2}|2100)-(0[1-9]|1[0-2])$/.test(rawPeriod)
      ? rawPeriod
      : null;
  const rawBucket = typeof ref.scalars.bucket === 'string' ? ref.scalars.bucket : null;
  const preferredBucket =
    rawBucket === 'd7_plus' ||
    rawBucket === 'h72_168' ||
    rawBucket === 'h24_72' ||
    rawBucket === 'failed_recent'
      ? rawBucket
      : null;
  // Evaluate against live DB clock (pg_catalog.now()) matching evaluateFlowScheduleCandidates;
  // never truncate live dispatch to 00:00:00Z from caller asOfDate.
  const lookup = await ctx.query<FlowScheduledSendMissedCandidateShape | null>(
    'sign.flow.scheduled_send_missed_eval',
    {
      ...(period ? { period } : {}),
      ...(preferredBucket ? { preferredBucket } : {}),
    },
  );
  if (lookup.status !== 'ok') {
    return 'module_disabled';
  }
  const row = lookup.value;
  if (!row || !row.hasData) return null;
  return row;
}

function flowMonthEndStatusLabel(status: string, language: 'vi' | 'en' = 'vi'): string {
  return language === 'en'
    ? (FLOW_MONTH_END_STATUS_LABELS_EN[status] ?? status)
    : (FLOW_MONTH_END_STATUS_LABELS_VI[status] ?? status);
}

function flowMonthEndStockCloseLabel(open: boolean, language: 'vi' | 'en' = 'vi'): string {
  return language === 'en' ? (open ? 'yes' : 'no') : open ? 'có' : 'không';
}

async function isFirstMonthEndWindowForPeriod(
  trx: Transaction<Database>,
  orgId: string,
  flowId: string,
  legalEntityId: string,
  periodYm: string,
  excludeIdempotencyKey?: string,
): Promise<boolean> {
  const compactEntity = legalEntityId.replace(/-/g, '').toLowerCase();
  const keyPrefix = `sched:${flowId}:me:${compactEntity}:${periodYm}:`;
  // Suppress duplicate task creation only if an earlier window for this (flow, entity, period)
  // actually succeeded on kernel.flow.create_task OR an overlapping run with an unexpired lease
  // is currently in flight. Partial/refused/expired runs must not block later windows from creating
  // the month's kickoff task.
  const { rows } = await sql<{ exists: boolean }>`
    SELECT EXISTS (
      SELECT 1 FROM ludy_kernel.automation_flow_run r
      WHERE r.org_id = ${orgId}::uuid
        AND r.flow_id = ${flowId}::uuid
        AND r.idempotency_key LIKE ${`${keyPrefix}%`}
        AND (${excludeIdempotencyKey ?? null}::text IS NULL OR r.idempotency_key <> ${excludeIdempotencyKey ?? null}::text)
        AND (
          EXISTS (
            SELECT 1 FROM ludy_kernel.automation_flow_step_run s
            WHERE s.org_id = r.org_id
              AND s.run_id = r.id
              AND s.action_type = 'kernel.flow.create_task'
              AND s.status = 'succeeded'
          )
          OR (
            r.status IN ('queued', 'running', 'waiting_ai')
            AND r.lease_expires_at > pg_catalog.now()
            AND (
              ${excludeIdempotencyKey ?? null}::text IS NULL
              OR r.started_at < COALESCE(
                (SELECT cur.started_at FROM ludy_kernel.automation_flow_run cur
                 WHERE cur.org_id = ${orgId}::uuid
                   AND cur.flow_id = ${flowId}::uuid
                   AND cur.idempotency_key = ${excludeIdempotencyKey ?? null}::text
                 LIMIT 1),
                pg_catalog.now()
              )
            )
          )
        )
    ) AS exists`.execute(trx);
  return rows[0]?.exists !== true;
}

async function loadFinanceMonthEndReadiness(
  trx: Transaction<Database>,
  orgId: string,
  legalEntityId: string,
  periodYm: string,
  monthFrom: string,
  monthNext: string,
  monthEndDate: string,
  todayIso: string,
): Promise<FinanceMonthEndReadiness> {
  const lockRow = await trx
    .selectFrom('ludy_finance.period_lock')
    .select(['locked_through'])
    .where('org_id', '=', orgId)
    .where('legal_entity_id', '=', legalEntityId)
    .executeTakeFirst();
  if (lockRow?.locked_through && lockRow.locked_through >= monthEndDate) {
    return {
      periodLocked: true,
      hasData: false,
      status: 'no_data',
      pendingProposals: 0,
      unbookedBankLines: 0,
      portalListsCount: 0,
      stockCloseOpen: false,
      openItemsCount: 0,
    };
  }

  const quarterPeriod = flowMonthEndQuarterPeriod(periodYm);
  const { rows: hasDataRows } = await sql<{ has_data: boolean }>`
    SELECT (
      EXISTS (
        SELECT 1 FROM ludy_finance.journal_entry e
        WHERE e.org_id = ${orgId}::uuid
          AND e.legal_entity_id = ${legalEntityId}::uuid
          AND e.entry_date <= ${monthEndDate}::date
      )
      OR EXISTS (
        SELECT 1 FROM ludy_finance.bank_line bl
        WHERE bl.org_id = ${orgId}::uuid
          AND bl.legal_entity_id = ${legalEntityId}::uuid
          AND bl.value_date <= ${monthEndDate}::date
          AND NOT EXISTS (
            SELECT 1 FROM ludy_finance.bank_feed_account bfa
            WHERE bfa.org_id = bl.org_id
              AND bfa.legal_entity_id = bl.legal_entity_id
              AND bl.id = ANY (bfa.removed_line_ids)
          )
      )
      OR EXISTS (
        SELECT 1 FROM ludy_finance.purchase_document d
        WHERE d.org_id = ${orgId}::uuid
          AND d.legal_entity_id = ${legalEntityId}::uuid
          AND d.invoice_date <= ${monthEndDate}::date
      )
      OR EXISTS (
        SELECT 1 FROM ludy_finance.stock_move m
        WHERE m.org_id = ${orgId}::uuid
          AND m.legal_entity_id = ${legalEntityId}::uuid
          AND m.move_date <= ${monthEndDate}::date
      )
      OR EXISTS (
        SELECT 1 FROM ludy_finance.portal_invoice_list pl
        WHERE pl.org_id = ${orgId}::uuid
          AND pl.legal_entity_id = ${legalEntityId}::uuid
          AND pl.status = 'done'
          AND pl.removed_at IS NULL
          AND pl.period IN (${periodYm}, ${quarterPeriod})
      )
    ) AS has_data`.execute(trx);

  if (hasDataRows[0]?.has_data !== true) {
    return {
      periodLocked: false,
      hasData: false,
      status: 'no_data',
      pendingProposals: 0,
      unbookedBankLines: 0,
      portalListsCount: 0,
      stockCloseOpen: false,
      openItemsCount: 0,
    };
  }

  const latestRevisionSql = (alias: string) => sql`
    NOT EXISTS (
      SELECT 1 FROM ludy_finance.journal_entry later
      WHERE later.org_id = ${sql.ref(`${alias}.org_id`)}
        AND later.source_type = ${sql.ref(`${alias}.source_type`)}
        AND later.source_id = ${sql.ref(`${alias}.source_id`)}
        AND later.source_revision > ${sql.ref(`${alias}.source_revision`)}
    )`;

  // Match modules/finance/src/month-close.ts and stock-close.ts: stock close is only actionable after the month ends.
  const monthEnded = monthNext <= todayIso;
  const [pendingPropRes, unbookedBankRes, portalRes, stockRes] = await Promise.all([
    sql<{ n: string }>`
      SELECT pg_catalog.count(*)::text AS n
      FROM ludy_kernel.proposal p
      CROSS JOIN LATERAL (
        SELECT COALESCE(
          CASE WHEN p.payload ->> 'date' ~ ${FLOW_DATE_ISO_RE_SQL} THEN p.payload ->> 'date' END,
          CASE WHEN p.payload #>> '{invoice,issueDate}' ~ ${FLOW_DATE_ISO_RE_SQL} THEN p.payload #>> '{invoice,issueDate}' END,
          pg_catalog.to_char(p.created_at AT TIME ZONE 'Asia/Ho_Chi_Minh', 'YYYY-MM-DD')
        ) AS dated
      ) d
      WHERE p.org_id = ${orgId}::uuid
        AND p.legal_entity_id = ${legalEntityId}::uuid
        AND p.status = 'pending'
        AND p.command LIKE 'finance.%'
        AND d.dated >= ${monthFrom}
        AND d.dated < ${monthNext}`.execute(trx),
    sql<{ n: string }>`
      SELECT pg_catalog.count(*)::text AS n
      FROM ludy_finance.bank_line bl
      WHERE bl.org_id = ${orgId}::uuid
        AND bl.legal_entity_id = ${legalEntityId}::uuid
        AND bl.value_date >= ${monthFrom}::date
        AND bl.value_date < ${monthNext}::date
        AND NOT EXISTS (
          SELECT 1 FROM ludy_finance.bank_feed_account bfa
          WHERE bfa.org_id = bl.org_id
            AND bfa.legal_entity_id = bl.legal_entity_id
            AND bl.id = ANY (bfa.removed_line_ids)
        )
        AND NOT EXISTS (
          SELECT 1 FROM ludy_finance.cash_voucher cv
          JOIN ludy_finance.journal_entry je
            ON je.org_id = cv.org_id
           AND je.source_id = cv.id
           AND je.source_type = 'finance.cash_voucher'
           AND je.reverses_entry_id IS NULL
           AND ${latestRevisionSql('je')}
          WHERE cv.org_id = bl.org_id
            AND (cv.bank_line_id = bl.id OR cv.counter_bank_line_id = bl.id)
            AND NOT EXISTS (
              SELECT 1 FROM ludy_finance.journal_entry r
              WHERE r.org_id = je.org_id AND r.reverses_entry_id = je.id
            )
        )
        AND NOT EXISTS (
          SELECT 1 FROM ludy_finance.bank_line_voucher_link bvl
          JOIN ludy_finance.journal_entry je
            ON je.org_id = bvl.org_id
           AND je.source_id = bvl.voucher_id
           AND je.source_type = 'finance.cash_voucher'
           AND je.reverses_entry_id IS NULL
           AND ${latestRevisionSql('je')}
          WHERE bvl.org_id = bl.org_id
            AND bvl.bank_line_id = bl.id
            AND bvl.unlinked_at IS NULL
            AND NOT EXISTS (
              SELECT 1 FROM ludy_finance.journal_entry r
              WHERE r.org_id = je.org_id AND r.reverses_entry_id = je.id
            )
        )
        AND NOT EXISTS (
          SELECT 1 FROM ludy_finance.journal_voucher jv
          WHERE jv.org_id = bl.org_id
            AND jv.payout_bank_line_id = bl.id
            AND NOT (
              EXISTS (
                SELECT 1 FROM ludy_finance.journal_entry je
                WHERE je.org_id = jv.org_id
                  AND je.source_id = jv.id
                  AND je.source_type = 'finance.journal_voucher'
                  AND je.reverses_entry_id IS NULL
              )
              AND NOT EXISTS (
                SELECT 1 FROM ludy_finance.journal_entry je
                WHERE je.org_id = jv.org_id
                  AND je.source_id = jv.id
                  AND je.source_type = 'finance.journal_voucher'
                  AND je.reverses_entry_id IS NULL
                  AND NOT EXISTS (
                    SELECT 1 FROM ludy_finance.journal_entry r
                    WHERE r.org_id = je.org_id AND r.reverses_entry_id = je.id
                  )
              )
            )
        )
        AND NOT EXISTS (
          SELECT 1 FROM ludy_kernel.proposal bp
          WHERE bp.org_id = bl.org_id
            AND bp.status = 'pending'
            AND bp.command IN (
              ${VOUCHER_COMMAND},
              ${PAYROLL_PAYMENT_COMMAND},
              ${MARKETPLACE_PAYOUT_COMMAND},
              ${SUPPLIER_PAYMENT_SETTLE_COMMAND}
            )
            AND (
              pg_catalog.lower(bp.payload ->> 'bankLineId') = pg_catalog.lower(bl.id::text)
              OR pg_catalog.lower(bp.payload ->> 'counterBankLineId') = pg_catalog.lower(bl.id::text)
            )
        )`.execute(trx),
    sql<{ n: string }>`
      SELECT pg_catalog.count(*)::text AS n
      FROM ludy_finance.portal_invoice_list pl
      WHERE pl.org_id = ${orgId}::uuid
        AND pl.legal_entity_id = ${legalEntityId}::uuid
        AND pl.status = 'done'
        AND pl.removed_at IS NULL
        AND pl.period IN (${periodYm}, ${quarterPeriod})`.execute(trx),
    monthEnded
      ? sql<{ has_open_stock: boolean }>`
          SELECT EXISTS (
            SELECT 1 FROM ludy_finance.stock_move m
            WHERE m.org_id = ${orgId}::uuid
              AND m.legal_entity_id = ${legalEntityId}::uuid
              AND m.move_date < ${monthNext}::date
              AND m.move_date >= COALESCE(
                (SELECT pg_catalog.max(p.period_month) + INTERVAL '1 month'
                 FROM ludy_finance.stock_period p
                 WHERE p.org_id = m.org_id
                   AND p.legal_entity_id = m.legal_entity_id
                   AND p.period_month < ${monthFrom}::date),
                DATE '0001-01-01'
              )
              AND NOT EXISTS (
                SELECT 1 FROM ludy_finance.stock_period sp
                WHERE sp.org_id = m.org_id
                  AND sp.legal_entity_id = m.legal_entity_id
                  AND sp.period_month >= ${monthFrom}::date
              )
          ) AS has_open_stock`.execute(trx)
      : Promise.resolve({ rows: [{ has_open_stock: false }] }),
  ]);

  const pendingProposals = Math.max(0, Number(pendingPropRes.rows[0]?.n ?? 0));
  const unbookedBankLines = Math.max(0, Number(unbookedBankRes.rows[0]?.n ?? 0));
  const portalListsCount = Math.max(0, Number(portalRes.rows[0]?.n ?? 0));
  const stockCloseOpen = stockRes.rows[0]?.has_open_stock === true;
  const openItemsCount = pendingProposals + unbookedBankLines + (stockCloseOpen ? 1 : 0);

  return {
    periodLocked: false,
    hasData: true,
    status: openItemsCount > 0 ? 'needs_review' : 'ready',
    pendingProposals,
    unbookedBankLines,
    portalListsCount,
    stockCloseOpen,
    openItemsCount,
  };
}

function flowClampDayToMonth(periodYm: string, dayOfMonth: number): string {
  const year = Number(periodYm.slice(0, 4));
  const month = Number(periodYm.slice(5, 7));
  const maxDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const clamped = Math.max(1, Math.min(Math.trunc(dayOfMonth), maxDay));
  return `${periodYm}-${String(clamped).padStart(2, '0')}`;
}

function flowRecurringMemo(label: string, periodYm: string): string {
  const base = `Chi phí định kỳ: ${label.trim()}`;
  const suffix = ` (${periodYm})`;
  const maxBase = 300 - suffix.length;
  return `${base.length > maxBase ? base.slice(0, maxBase).trimEnd() : base}${suffix}`;
}

function flowMonthEndFallbackSummary(
  triggerMap: ReadonlyMap<string, unknown>,
  language: 'vi' | 'en',
): string {
  const period = String(triggerMap.get('monthEnd.period') ?? '');
  const rawDays = triggerMap.get('monthEnd.daysUntilEnd');
  const daysUntilEnd =
    typeof rawDays === 'number' && Number.isFinite(rawDays) ? rawDays : 0;
  const monthEndDate = String(triggerMap.get('monthEnd.monthEndDate') ?? '');
  const status = String(triggerMap.get('monthEnd.status') ?? 'no_data');
  const statusText = flowMonthEndStatusLabel(status, language);
  const windowText = formatMonthEndWindowLabel(daysUntilEnd, language);
  const pendingProposals = Number(triggerMap.get('monthEnd.pendingProposals') ?? 0);
  const unbookedBankLines = Number(triggerMap.get('monthEnd.unbookedBankLines') ?? 0);
  const portalListsCount = Number(triggerMap.get('monthEnd.portalListsCount') ?? 0);
  const stockCloseOpen = triggerMap.get('monthEnd.stockCloseOpen') === true;
  const stockCloseText = flowMonthEndStockCloseLabel(stockCloseOpen, language);
  const openItemsCount = Number(triggerMap.get('monthEnd.openItemsCount') ?? 0);
  if (language === 'en') {
    return `Month-end close review for ${period} (${windowText}, month end ${monthEndDate}, status: ${statusText}): ${pendingProposals} pending finance proposals, ${unbookedBankLines} unbooked bank lines, ${portalListsCount} portal invoice lists recorded, stock close open: ${stockCloseText} (open items: ${openItemsCount}). Open Ludy Finance to review and lock manually.`;
  }
  return `Rà soát khóa sổ kỳ ${period} (${windowText}, hạn cuối kỳ ${monthEndDate}, trạng thái: ${statusText}): ${pendingProposals} đề xuất tài chính chờ duyệt, ${unbookedBankLines} dòng sao kê chưa hạch toán, ${portalListsCount} bảng kê cổng thuế đã ghi nhận, khóa kho mở: ${stockCloseText} (tổng mục mở: ${openItemsCount}). Mở Ludy Tài chính để kiểm tra, hoàn tất đối chiếu và tự tay khóa sổ.`;
}

function flowBudgetFallbackSummary(
  triggerMap: ReadonlyMap<string, unknown>,
  language: 'vi' | 'en',
): string {
  const cat = String(triggerMap.get('budget.category') ?? 'office_other');
  const label =
    language === 'en'
      ? (FLOW_BUDGET_CATEGORY_LABELS_EN[cat] ?? cat)
      : (FLOW_BUDGET_CATEGORY_LABELS_VI[cat] ?? cat);
  const rawPct = triggerMap.get('budget.percentUsed');
  const rawThreshold = triggerMap.get('budget.threshold');
  const threshold =
    typeof rawThreshold === 'number' && Number.isFinite(rawThreshold) ? rawThreshold : 80;
  const pctText =
    typeof rawPct === 'number' && Number.isFinite(rawPct)
      ? `${rawPct.toFixed(1)}%`
      : typeof rawPct === 'string' && /^-?\d+(?:\.\d+)?$/.test(rawPct)
        ? `${rawPct}%`
        : null;
  if (language === 'en') {
    return pctText
      ? `1 category at or above ${threshold}% of monthly budget: ${label} (${pctText}).`
      : `1 category at or above ${threshold}% of monthly budget: ${label} (no cap set).`;
  }
  return pctText
    ? `1 nhóm chi phí chạm từ ${threshold}% ngân sách tháng: ${label} (${pctText}).`
    : `1 nhóm chi phí chạm từ ${threshold}% ngân sách tháng: ${label} (chưa đặt hạn mức).`;
}

type FlowProposalPreparer = (
  ctx: CommandContext,
  input: {
    flowId: string;
    flowRunId: string;
    actingUserId: string;
    command: FlowProposalAction;
    title?: string | undefined;
    payload: Record<string, unknown>;
    legalEntityId?: string | null | undefined;
    tainted: boolean;
  },
  actorCtx: AutomationActorContext,
) => Promise<FlowPreparedProposal>;

async function resolveProposalLegalEntity(
  ctx: CommandContext,
  preferredEntityId: string | null | undefined,
  actorCtx: AutomationActorContext,
): Promise<string> {
  const entityId = preferredEntityId ?? (await resolveDefaultLegalEntityId(ctx.trx, ctx.orgId));
  if (!actorHasEntityAccess(actorCtx, entityId)) {
    throw new DomainError('LEGAL_ENTITY_NOT_ALLOWED', 403, 'Acting user cannot propose into this legal entity');
  }
  return entityId;
}

const zFlowConversationReplyPayload = z.strictObject({
  conversationId: zId,
  body: z.string().trim().min(1).max(4000),
  lastSeenSeq: z.number().int().positive().optional(),
  savedReplyId: zId.optional(),
  citedItemIds: z.array(zId).min(1).max(20).optional(),
});

const zFlowQuoteSendPayload = z
  .strictObject({
    quoteId: zId.optional(),
    id: zId.optional(),
    via: z.enum(['email', 'link']).optional(),
    to: z.string().trim().max(254).optional(),
  })
  .refine((v) => v.quoteId !== undefined || v.id !== undefined, {
    message: 'quoteId is required',
  });

const zFlowBookingZnsPayload = z.strictObject({
  bookingId: zId,
});

const zFlowOrderZnsPayload = z.strictObject({
  orderId: zId,
  noticeType: z.enum(['order_confirmed', 'order_shipped', 'order_delivered']),
  shipmentId: zId.nullable().optional(),
});

const zFlowEmailSchedulePayload = z
  .strictObject({
    id: zId.optional(),
    campaignId: zId.optional(),
    sendAt: z.iso.datetime({ offset: true }).optional(),
    scheduledAt: z.iso.datetime({ offset: true }).optional(),
  })
  .refine((v) => v.id !== undefined || v.campaignId !== undefined, {
    message: 'campaign id is required',
  });

export const FLOW_PROPOSAL_PREPARERS: Readonly<Partial<Record<FlowProposalAction, FlowProposalPreparer>>> = {
  'kernel.conversation.reply_approved': async (ctx, input, actorCtx) => {
    const parsed = zFlowConversationReplyPayload.safeParse(input.payload);
    if (!parsed.success) {
      throw new DomainError('VALIDATION', 422, 'Invalid conversation reply proposal payload');
    }
    if (hasNamePlaceholder(parsed.data.body)) {
      throw new DomainError('REPLY_PLACEHOLDER', 422, 'Reply body contains an unexpanded name placeholder');
    }
    const conv = await ctx.trx
      .selectFrom('ludy_kernel.conversation')
      .select(['id', 'kind', 'channel_connection_id', 'last_seq'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', parsed.data.conversationId)
      .executeTakeFirst();
    if (!conv) {
      throw new DomainError('NOT_FOUND', 404, 'Target conversation not found');
    }
    const canAccess = await actorCanAccessConversation(ctx.trx, ctx.orgId, actorCtx, conv, true);
    if (!canAccess) {
      throw new DomainError(
        'RECORD_UNREADABLE',
        403,
        'Acting user does not have access to the target conversation',
      );
    }
    const legalEntityId = await resolveProposalLegalEntity(ctx, input.legalEntityId, actorCtx);
    return {
      kind: 'kernel.conversation_reply',
      title: input.title ?? 'Flow: Reply to customer conversation',
      payload: {
        conversationId: conv.id.toLowerCase(),
        body: parsed.data.body,
        lastSeenSeq: parsed.data.lastSeenSeq ?? conv.last_seq,
        ...(parsed.data.savedReplyId ? { savedReplyId: parsed.data.savedReplyId.toLowerCase() } : {}),
        ...(parsed.data.citedItemIds
          ? { citedItemIds: parsed.data.citedItemIds.map((id) => id.toLowerCase()) }
          : {}),
      },
      legalEntityId,
    };
  },

  'crm.quote.send_approved': async (ctx, input, actorCtx) => {
    const parsed = zFlowQuoteSendPayload.safeParse(input.payload);
    if (!parsed.success) {
      throw new DomainError('VALIDATION', 422, 'Invalid quote send proposal payload');
    }
    const quoteId = parsed.data.quoteId ?? parsed.data.id!;
    const quote = await ctx.trx
      .selectFrom('ludy_crm.quote')
      .select(['id', 'version', 'issuer_entity_id', 'number'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', quoteId)
      .executeTakeFirst();
    if (!quote) {
      throw new DomainError('NOT_FOUND', 404, 'Target quote not found');
    }
    assertRecordEntityMatchesFlowScope(quote.issuer_entity_id, input.legalEntityId);
    const legalEntityId = await resolveProposalLegalEntity(
      ctx,
      quote.issuer_entity_id ?? input.legalEntityId,
      actorCtx,
    );
    return {
      kind: 'crm.quote_send',
      title: input.title ?? `Flow: Send quote ${quote.number ?? quote.id}`,
      payload: {
        quoteId: quote.id.toLowerCase(),
        version: quote.version,
        via: parsed.data.via ?? 'link',
        ...(parsed.data.to ? { to: parsed.data.to } : {}),
      },
      legalEntityId,
    };
  },

  'crm.booking.zns_remind_approved': async (ctx, input, actorCtx) => {
    const parsed = zFlowBookingZnsPayload.safeParse(input.payload);
    if (!parsed.success) {
      throw new DomainError('VALIDATION', 422, 'Invalid booking ZNS proposal payload');
    }
    const booking = await ctx.trx
      .selectFrom('ludy_crm.booking')
      .select(['id'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', parsed.data.bookingId)
      .executeTakeFirst();
    if (!booking) {
      throw new DomainError('NOT_FOUND', 404, 'Target booking not found');
    }
    const legalEntityId = await resolveProposalLegalEntity(ctx, input.legalEntityId, actorCtx);
    return {
      kind: 'crm.booking_zns_remind',
      title: input.title ?? 'Flow: Send booking ZNS reminder',
      payload: {
        bookingId: booking.id.toLowerCase(),
      },
      legalEntityId,
    };
  },

  'crm.order.zns_notify_approved': async (ctx, input, actorCtx) => {
    const parsed = zFlowOrderZnsPayload.safeParse(input.payload);
    if (!parsed.success) {
      throw new DomainError('VALIDATION', 422, 'Invalid order ZNS proposal payload');
    }
    const order = await ctx.trx
      .selectFrom('ludy_crm.sales_order')
      .select(['id', 'issuer_entity_id'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', parsed.data.orderId)
      .executeTakeFirst();
    if (!order) {
      throw new DomainError('NOT_FOUND', 404, 'Target sales order not found');
    }
    assertRecordEntityMatchesFlowScope(order.issuer_entity_id, input.legalEntityId);
    const legalEntityId = await resolveProposalLegalEntity(
      ctx,
      order.issuer_entity_id ?? input.legalEntityId,
      actorCtx,
    );
    return {
      kind: 'crm.order_zns_notify',
      title: input.title ?? 'Flow: Send order ZNS notification',
      payload: {
        orderId: order.id.toLowerCase(),
        noticeType: parsed.data.noticeType,
        ...(parsed.data.shipmentId ? { shipmentId: parsed.data.shipmentId.toLowerCase() } : {}),
      },
      legalEntityId,
    };
  },

  'email.campaign.schedule_approved': async (ctx, input, actorCtx) => {
    const parsed = zFlowEmailSchedulePayload.safeParse(input.payload);
    if (!parsed.success) {
      throw new DomainError('VALIDATION', 422, 'Invalid email campaign schedule proposal payload');
    }
    const campaignId = parsed.data.id ?? parsed.data.campaignId!;
    const sendAt = parsed.data.sendAt ?? parsed.data.scheduledAt;
    const campaign = await ctx.trx
      .selectFrom('ludy_email.campaign')
      .select(['id', 'name'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', campaignId)
      .executeTakeFirst();
    if (!campaign) {
      throw new DomainError('NOT_FOUND', 404, 'Target email campaign not found');
    }
    const legalEntityId = await resolveProposalLegalEntity(ctx, input.legalEntityId, actorCtx);
    return {
      kind: 'email.campaign_schedule',
      title: input.title ?? `Flow: Schedule email campaign ${campaign.name}`,
      payload: {
        id: campaign.id.toLowerCase(),
        ...(sendAt ? { sendAt } : {}),
      },
      legalEntityId,
    };
  },

  'finance.einvoice_draft.create_approved': async (ctx, input, actorCtx) => {
    const raw = input.payload;
    const rawEntity = isUuid(raw.legalEntityId) ? raw.legalEntityId : null;
    assertRecordEntityMatchesFlowScope(rawEntity, input.legalEntityId);
    let legalEntityId = await resolveProposalLegalEntity(
      ctx,
      rawEntity ?? input.legalEntityId,
      actorCtx,
    );

    const directCandidate = { ...raw, draftId: null, legalEntityId };
    const directParsed = zEInvoiceDraftSave.safeParse(directCandidate);
    if (directParsed.success) {
      if (directParsed.data.buyer.partyId) {
        const party = await ctx.trx
          .selectFrom('ludy_kernel.party')
          .select('id')
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', directParsed.data.buyer.partyId)
          .executeTakeFirst();
        if (!party) {
          throw new DomainError('NOT_FOUND', 404, 'Target buyer party not found');
        }
      }
      if (directParsed.data.seriesId) {
        const series = await ctx.trx
          .selectFrom('ludy_finance.einvoice_series')
          .select('id')
          .where('org_id', '=', ctx.orgId)
          .where('legal_entity_id', '=', legalEntityId)
          .where('id', '=', directParsed.data.seriesId)
          .executeTakeFirst();
        if (!series) {
          throw new DomainError('NOT_FOUND', 404, 'Target e-invoice series not found');
        }
      }
      return {
        kind: 'finance.einvoice_draft_create',
        title: input.title ?? 'Flow: Create sales e-invoice draft',
        payload: { ...directParsed.data, draftId: null, legalEntityId },
        legalEntityId,
      };
    }

    // Shorthand synthesis for 1-click starter templates (deal won, quote accepted, eSign deposit).
    let partyId: string | null = isUuid(raw.partyId) ? raw.partyId : null;
    let amountStr: string | null =
      typeof raw.amount === 'string' && /^\d{1,12}(\.\d{1,6})?$/.test(raw.amount.trim())
        ? raw.amount.trim()
        : null;
    let sourceCurrency: string | null =
      typeof raw.currency === 'string' && /^[A-Za-z]{3}$/.test(raw.currency.trim())
        ? raw.currency.trim().toUpperCase()
        : null;
    let quoteLines:
      | Array<{
          description: string;
          unit: string | null;
          quantity: string;
          unitPrice: string;
          vatRate: string;
        }>
      | null = null;

    if ((!partyId || !amountStr || !sourceCurrency) && isUuid(raw.dealId)) {
      const deal = await ctx.trx
        .selectFrom('ludy_crm.deal')
        .select(['party_id', 'amount', 'currency'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', raw.dealId)
        .executeTakeFirst();
      if (deal) {
        if (!partyId) partyId = deal.party_id;
        if (!amountStr && deal.amount) amountStr = deal.amount;
        if (!sourceCurrency && deal.currency) sourceCurrency = deal.currency.toUpperCase();
      }
    }
    if (isUuid(raw.quoteId)) {
      const quote = await ctx.trx
        .selectFrom('ludy_crm.quote')
        .select(['party_id', 'subtotal', 'vat_amount', 'total', 'promo_discount_amount', 'currency', 'issuer_entity_id'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', raw.quoteId)
        .executeTakeFirst();
      if (quote) {
        assertRecordEntityMatchesFlowScope(quote.issuer_entity_id, input.legalEntityId);
        if (!partyId) partyId = quote.party_id;
        if (rawEntity === null && input.legalEntityId === null && quote.issuer_entity_id) {
          legalEntityId = await resolveProposalLegalEntity(ctx, quote.issuer_entity_id, actorCtx);
        }
        if (!sourceCurrency && quote.currency) sourceCurrency = quote.currency.toUpperCase();
        // Refuse quotes carrying invoice-level promo discounts so VAT and net totals are never misstated;
        // finance e-invoice drafts require line-level pricing and must be prepared manually for promo quotes.
        if (money(quote.promo_discount_amount ?? '0').gt(0)) {
          throw new DomainError(
            'QUOTE_PROMO_DISCOUNT_MANUAL',
            422,
            'Quotes with promo discounts require manual e-invoice drafting to preserve tax and discount breakdown',
          );
        }
        // Load selected pre-tax item lines so VAT is never applied twice on top of quote.total
        // and line-level discount_percent is reflected in net unitPrice (matching numeric(24,8)).
        const qLines = await ctx.trx
          .selectFrom('ludy_crm.quote_line')
          .select([
            'kind',
            'description',
            'unit',
            'quantity',
            'unit_price',
            'discount_percent',
            'amount',
            'vat_rate',
            'optional',
            'selected',
          ])
          .where('org_id', '=', ctx.orgId)
          .where('quote_id', '=', raw.quoteId)
          .orderBy('line_no', 'asc')
          .execute();
        const activeLines = qLines.filter((l) => l.kind === 'item' && (!l.optional || l.selected));
        const quoteCurrency = (quote.currency || 'VND').toUpperCase();
        const scale = CURRENCY_MINOR_UNITS[quoteCurrency] ?? 0;
        const mappedLines = activeLines
          .filter((l) => l.description.trim().length > 0 && money(l.amount ?? '0').gt(0))
          .map((l) => {
            const qty = l.quantity && money(l.quantity).gt(0) ? l.quantity : '1';
            const hasLineDiscount =
              l.discount_percent !== null &&
              l.discount_percent !== undefined &&
              money(l.discount_percent).gt(0);
            const unitPrice =
              !hasLineDiscount && l.unit_price && money(l.unit_price).gt(0)
                ? money(l.unit_price).toDecimalPlaces(6, Decimal.ROUND_HALF_UP).toFixed()
                : money(l.amount).div(money(qty)).toDecimalPlaces(6, Decimal.ROUND_HALF_UP).toFixed();
            const vatRate =
              l.vat_rate && l.vat_rate.trim().length > 0 ? l.vat_rate.trim() : '0';
            return {
              description: l.description.trim().slice(0, 500),
              unit: l.unit?.trim() || 'Gói',
              quantity: qty,
              unitPrice,
              vatRate,
            };
          });
        if (mappedLines.length > 0) {
          const recomputedSubtotal = mappedLines.reduce((sum, l) => {
            const totals = computeLineTotals({
              quantity: l.quantity,
              unitPrice: l.unitPrice,
              vatRate: l.vatRate,
              minorUnits: scale,
            });
            return sum.plus(money(totals.amount));
          }, money(0));
          if (!recomputedSubtotal.equals(money(quote.subtotal ?? '0'))) {
            throw new DomainError(
              'QUOTE_TOTAL_MISMATCH',
              422,
              'Synthesized e-invoice line subtotal does not match quote subtotal; draft e-invoice manually',
            );
          }
          quoteLines = mappedLines;
          if (!amountStr) amountStr = quote.subtotal || quote.total;
        } else if (!amountStr) {
          const explicitVat = typeof raw.vatRate === 'string' && raw.vatRate.trim().length > 0;
          // Without mapped item lines, default vatRate for quotes is '0', so preserve quote.total
          // unless an explicit vatRate was supplied (in which case use pre-tax quote.subtotal).
          amountStr = explicitVat
            ? quote.subtotal && money(quote.subtotal).gt(0)
              ? quote.subtotal
              : quote.total
            : quote.total && money(quote.total).gt(0)
              ? quote.total
              : quote.subtotal;
        }
      }
    }
    if (isUuid(raw.envelopeId)) {
      if (!amountStr) {
        const deposit = await ctx.trx
          .selectFrom('ludy_sign.envelope_deposit')
          .select(['amount', 'currency'])
          .where('org_id', '=', ctx.orgId)
          .where('envelope_id', '=', raw.envelopeId)
          .executeTakeFirst();
        if (deposit?.amount) {
          amountStr = deposit.amount;
          if (deposit.currency) sourceCurrency = deposit.currency.toUpperCase();
        }
      }
      if (!partyId || (rawEntity === null && input.legalEntityId === null)) {
        const env = await ctx.trx
          .selectFrom('ludy_sign.envelope')
          .select(['source_kind', 'source_id'])
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', raw.envelopeId)
          .executeTakeFirst();
        if (env?.source_kind === 'crm_quote' && isUuid(env.source_id)) {
          const srcQuote = await ctx.trx
            .selectFrom('ludy_crm.quote')
            .select(['party_id', 'issuer_entity_id'])
            .where('org_id', '=', ctx.orgId)
            .where('id', '=', env.source_id)
            .executeTakeFirst();
          if (srcQuote) {
            assertRecordEntityMatchesFlowScope(srcQuote.issuer_entity_id, input.legalEntityId);
            if (!partyId) partyId = srcQuote.party_id;
            if (rawEntity === null && input.legalEntityId === null && srcQuote.issuer_entity_id) {
              legalEntityId = await resolveProposalLegalEntity(ctx, srcQuote.issuer_entity_id, actorCtx);
            }
          }
        } else if (env?.source_kind === 'crm_order' && isUuid(env.source_id)) {
          const srcOrder = await ctx.trx
            .selectFrom('ludy_crm.sales_order')
            .select(['party_id', 'issuer_entity_id'])
            .where('org_id', '=', ctx.orgId)
            .where('id', '=', env.source_id)
            .executeTakeFirst();
          if (srcOrder) {
            assertRecordEntityMatchesFlowScope(srcOrder.issuer_entity_id, input.legalEntityId);
            if (!partyId) partyId = srcOrder.party_id;
            if (rawEntity === null && input.legalEntityId === null && srcOrder.issuer_entity_id) {
              legalEntityId = await resolveProposalLegalEntity(ctx, srcOrder.issuer_entity_id, actorCtx);
            }
          }
        }
      }
    }

    if (!quoteLines && (!amountStr || !money(amountStr).greaterThan(0))) {
      throw new DomainError('VALIDATION', 422, 'E-invoice draft proposal requires a positive amount');
    }

    // Refuse silently relabeling a foreign-currency deal or quote into the org's book currency.
    if (sourceCurrency) {
      const tenantRow = await ctx.trx
        .selectFrom('ludy_kernel.tenant')
        .select(['localization_pack', 'base_currency'])
        .where('org_id', '=', ctx.orgId)
        .executeTakeFirst();
      const bookCurrency =
        tenantRow?.localization_pack && tenantRow.localization_pack !== 'vn' && tenantRow.base_currency
          ? tenantRow.base_currency.toUpperCase()
          : 'VND';
      if (sourceCurrency !== bookCurrency) {
        throw new DomainError(
          'CURRENCY_MISMATCH',
          422,
          `Source currency ${sourceCurrency} does not match invoice book currency ${bookCurrency}`,
        );
      }
    }

    const party = partyId
      ? await ctx.trx
          .selectFrom('ludy_kernel.party')
          .select(['id', 'kind', 'name', 'tax_code', 'address', 'email'])
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', partyId)
          .executeTakeFirst()
      : undefined;

    const defaultSeries = await ctx.trx
      .selectFrom('ludy_finance.einvoice_series')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', legalEntityId)
      .orderBy('is_default', 'desc')
      .orderBy('created_at', 'asc')
      .executeTakeFirst();

    const rawDesc =
      typeof raw.description === 'string' && raw.description.trim().length > 0
        ? raw.description.trim().slice(0, 500)
        : 'Doanh thu bán hàng / cung cấp dịch vụ';
    const dateStr =
      typeof raw.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(raw.date)
        ? raw.date
        : vietnamDateIso(ctx.now);
    const rawVat =
      typeof raw.vatRate === 'string' && raw.vatRate.trim().length > 0 && raw.vatRate.trim().length <= 20
        ? raw.vatRate.trim()
        : isUuid(raw.quoteId)
          ? '0'
          : reducedRateApplies(dateStr)
            ? '8'
            : '10';

    const synthesized = zEInvoiceDraftSave.safeParse({
      draftId: null,
      legalEntityId,
      date: dateStr,
      saleDate: null,
      lateReason: null,
      seriesId: defaultSeries?.id ?? null,
      buyer: {
        kind: party?.kind === 'organization' ? 'business' : 'individual',
        partyId: party?.id ?? null,
        taxCode: party?.tax_code ?? null,
        name: party?.name ?? 'Khách hàng',
        address: party?.address ?? null,
        email: party?.email ?? null,
        identity: null,
      },
      lines: quoteLines ?? [
        {
          description: rawDesc,
          unit: 'Gói',
          quantity: '1',
          unitPrice: money(amountStr!).toDecimalPlaces(6, Decimal.ROUND_HALF_UP).toFixed(),
          vatRate: rawVat,
        },
      ],
    });
    if (!synthesized.success) {
      throw new DomainError('VALIDATION', 422, 'Invalid e-invoice draft proposal payload');
    }

    return {
      kind: 'finance.einvoice_draft_create',
      title: input.title ?? 'Flow: Create sales e-invoice draft',
      payload: { ...synthesized.data, draftId: null, legalEntityId },
      legalEntityId,
    };
  },

  'finance.einvoice.issue': async (ctx, input, actorCtx) => {
    const parsed = zEInvoiceIssuePayload.safeParse(input.payload);
    if (!parsed.success) {
      throw new DomainError('VALIDATION', 422, 'Invalid e-invoice issue proposal payload');
    }
    const draft = await ctx.trx
      .selectFrom('ludy_finance.einvoice_draft')
      .select(['id', 'legal_entity_id'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', parsed.data.draftId)
      .executeTakeFirst();
    if (!draft) {
      throw new DomainError('NOT_FOUND', 404, 'Target e-invoice draft not found');
    }
    assertRecordEntityMatchesFlowScope(draft.legal_entity_id, input.legalEntityId);
    const legalEntityId = await resolveProposalLegalEntity(ctx, draft.legal_entity_id, actorCtx);
    return {
      kind: EINVOICE_ISSUE_KIND,
      title: input.title ?? 'Flow: Issue sales e-invoice',
      payload: parsed.data as Record<string, unknown>,
      legalEntityId,
    };
  },

};

async function prepareFlowSignDraftProposal(
  ctx: CommandContext,
  input: {
    flowId: string;
    flowRunId: string;
    actingUserId: string;
    command: FlowProposalAction;
    title?: string | undefined;
    payload: Record<string, unknown>;
    legalEntityId?: string | null | undefined;
    tainted: boolean;
  },
  actorCtx: AutomationActorContext,
): Promise<FlowPreparedProposal> {
  // Drop optional ID keys left blank after template interpolation (e.g. {{trigger.deal.id}} on standalone envelopes).
  const normalizedPayload: Record<string, unknown> = { ...input.payload };
  for (const idKey of [
    'dealId',
    'partyId',
    'quoteId',
    'salesOrderId',
    'sourceId',
    'templateId',
    'sourceEnvelopeId',
    'sourceFileId',
  ]) {
    if (typeof normalizedPayload[idKey] === 'string' && (normalizedPayload[idKey] as string).trim() === '') {
      delete normalizedPayload[idKey];
    }
  }
  const parsed = zSignFlowProposeDraftPayload.safeParse(normalizedPayload);
  if (!parsed.success) {
    throw new DomainError('VALIDATION', 422, 'Invalid eSign draft proposal payload');
  }
  if (
    parsed.data.sourceKind === 'hr_contract' ||
    parsed.data.sourceKind === 'meeting_minutes'
  ) {
    throw new DomainError(
      'SIGN_CONFIDENTIAL_FLOW_BLOCKED',
      403,
      'Confidential hr_contract and meeting_minutes envelopes cannot be used in Ludy Flows draft proposals',
    );
  }
  if (!ctx.command(SIGN_FLOW_PROPOSE_DRAFT_COMMAND)) {
    throw new DomainError('MODULE_OFF', 403, 'Sign module is not installed');
  }
  let resolvedEntityId = input.legalEntityId ?? null;
  let sourceEnvKind: string | null = null;
  let sourceEnvId: string | null = null;
  if (parsed.data.sourceEnvelopeId) {
    const envGuard = await ctx.trx
      .selectFrom('ludy_sign.envelope')
      .select(['source_kind', 'source_id', 'retained_org_visible'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', parsed.data.sourceEnvelopeId)
      .executeTakeFirst();
    if (envGuard) {
      if (
        envGuard.source_kind === 'hr_contract' ||
        envGuard.source_kind === 'meeting_minutes' ||
        envGuard.retained_org_visible === false
      ) {
        throw new DomainError(
          'SIGN_CONFIDENTIAL_FLOW_BLOCKED',
          403,
          'Confidential hr_contract, meeting_minutes, or private retained envelopes cannot be used in Ludy Flows draft proposals',
        );
      }
      sourceEnvKind = envGuard.source_kind;
      sourceEnvId = envGuard.source_id;
    }
  }
  const effectiveSourceKind =
    parsed.data.sourceKind !== undefined
      ? parsed.data.sourceKind
      : parsed.data.quoteId
        ? 'crm_quote'
        : parsed.data.salesOrderId
          ? 'crm_order'
          : 'standalone';
  if (effectiveSourceKind === 'crm_quote') {
    if (parsed.data.salesOrderId != null) {
      throw new DomainError(
        'SIGN_INVALID_SOURCE',
        422,
        'salesOrderId cannot be combined with crm_quote draft proposal',
      );
    }
    if (parsed.data.sourceId === null && parsed.data.quoteId) {
      throw new DomainError(
        'SIGN_INVALID_SOURCE',
        422,
        'Explicit null sourceId conflicts with quoteId for crm_quote draft proposal',
      );
    }
    if (
      parsed.data.quoteId &&
      parsed.data.sourceId &&
      parsed.data.quoteId.toLowerCase() !== parsed.data.sourceId.toLowerCase()
    ) {
      throw new DomainError(
        'SIGN_INVALID_SOURCE',
        422,
        'Conflicting quoteId and sourceId for crm_quote draft proposal',
      );
    }
  } else if (effectiveSourceKind === 'crm_order') {
    if (parsed.data.quoteId != null) {
      throw new DomainError(
        'SIGN_INVALID_SOURCE',
        422,
        'quoteId cannot be combined with crm_order draft proposal',
      );
    }
    if (parsed.data.sourceId === null && parsed.data.salesOrderId) {
      throw new DomainError(
        'SIGN_INVALID_SOURCE',
        422,
        'Explicit null sourceId conflicts with salesOrderId for crm_order draft proposal',
      );
    }
    if (
      parsed.data.salesOrderId &&
      parsed.data.sourceId &&
      parsed.data.salesOrderId.toLowerCase() !== parsed.data.sourceId.toLowerCase()
    ) {
      throw new DomainError(
        'SIGN_INVALID_SOURCE',
        422,
        'Conflicting salesOrderId and sourceId for crm_order draft proposal',
      );
    }
  } else if (effectiveSourceKind === 'standalone') {
    if (
      parsed.data.sourceId != null ||
      parsed.data.quoteId != null ||
      parsed.data.salesOrderId != null
    ) {
      throw new DomainError(
        'SIGN_INVALID_SOURCE',
        422,
        'Standalone draft proposals cannot specify sourceId, quoteId, or salesOrderId',
      );
    }
  } else if (effectiveSourceKind === 'project_acceptance') {
    if (parsed.data.quoteId != null || parsed.data.salesOrderId != null) {
      throw new DomainError(
        'SIGN_INVALID_SOURCE',
        422,
        'project_acceptance draft proposals cannot specify quoteId or salesOrderId',
      );
    }
  }
  const validatedSourceIdRaw =
    effectiveSourceKind === 'crm_quote'
      ? (parsed.data.quoteId ?? parsed.data.sourceId ?? null)
      : effectiveSourceKind === 'crm_order'
        ? (parsed.data.salesOrderId ?? parsed.data.sourceId ?? null)
        : effectiveSourceKind === 'standalone'
          ? null
          : (parsed.data.sourceId ?? null);
  const validatedSourceId = validatedSourceIdRaw ? validatedSourceIdRaw.toLowerCase() : null;
  const rawQuoteId =
    effectiveSourceKind === 'crm_quote' ? validatedSourceId : (parsed.data.quoteId ?? null);
  const rawOrderId =
    effectiveSourceKind === 'crm_order' ? validatedSourceId : (parsed.data.salesOrderId ?? null);
  const validatedPayload =
    effectiveSourceKind === 'crm_quote' || effectiveSourceKind === 'crm_order'
      ? {
          ...parsed.data,
          sourceKind: effectiveSourceKind,
          sourceId: validatedSourceId,
        }
      : parsed.data;
  let partyId: string | null = parsed.data.partyId ?? null;
  let dealAmount: string | null = null;
  let dealCurrency: string | null = null;
  let quoteTotal: string | null = null;
  let quoteCurrency: string | null = null;
  const quoteIsExplicit = Boolean(
    parsed.data.quoteId || (effectiveSourceKind === 'crm_quote' && validatedSourceId),
  );
  const crmEnabledRow = await sql<{ enabled: boolean }>`
    SELECT ludy_kernel.org_app_on(${ctx.orgId}::uuid, 'crm') AS enabled
  `.execute(ctx.trx);
  if (!crmEnabledRow.rows[0]?.enabled) {
    if (effectiveSourceKind === 'crm_quote' || effectiveSourceKind === 'crm_order') {
      throw new DomainError(
        'MODULE_OFF',
        403,
        'CRM module is required to verify crm_quote or crm_order draft proposals',
      );
    }
  } else {
    if (parsed.data.dealId) {
      const deal = await ctx.trx
        .selectFrom('ludy_crm.deal')
        .select(['party_id', 'amount', 'currency'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', parsed.data.dealId)
        .executeTakeFirst();
      if (deal) {
        if (!partyId) partyId = deal.party_id;
        dealAmount = deal.amount;
        dealCurrency = deal.currency;
      }
    }
    // Always look up the source envelope's linked CRM record when CRM is on so
    // legal-entity scope checks and resolvedEntityId cannot be bypassed by an explicit
    // sourceKind. Gate only party/price inference on allowSourceEnvCrmFallback.
    const allowSourceEnvCrmFallback =
      parsed.data.sourceKind === undefined && !rawQuoteId && !rawOrderId;
    const effectiveQuoteId = rawQuoteId ?? (sourceEnvKind === 'crm_quote' ? sourceEnvId : null);
    if (effectiveQuoteId) {
      const q = await ctx.trx
        .selectFrom('ludy_crm.quote')
        .select(['id', 'party_id', 'total', 'currency', 'issuer_entity_id'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', effectiveQuoteId)
        .executeTakeFirst();
      if (q) {
        assertRecordEntityMatchesFlowScope(q.issuer_entity_id, input.legalEntityId);
        if (!resolvedEntityId && q.issuer_entity_id) resolvedEntityId = q.issuer_entity_id;
        if (rawQuoteId === effectiveQuoteId || allowSourceEnvCrmFallback) {
          if (!partyId) partyId = q.party_id;
          quoteTotal = q.total;
          quoteCurrency = q.currency;
        }
      } else if (effectiveSourceKind === 'crm_quote' && rawQuoteId === effectiveQuoteId) {
        throw new DomainError('NOT_FOUND', 404, 'Referenced quote not found');
      }
    }
    const effectiveOrderId = rawOrderId ?? (sourceEnvKind === 'crm_order' ? sourceEnvId : null);
    if (effectiveOrderId) {
      const so = await ctx.trx
        .selectFrom('ludy_crm.sales_order')
        .select(['id', 'party_id', 'issuer_entity_id'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', effectiveOrderId)
        .executeTakeFirst();
      if (so) {
        assertRecordEntityMatchesFlowScope(so.issuer_entity_id, input.legalEntityId);
        if (!resolvedEntityId && so.issuer_entity_id) resolvedEntityId = so.issuer_entity_id;
        if (rawOrderId === effectiveOrderId || allowSourceEnvCrmFallback) {
          if (!partyId) partyId = so.party_id;
        }
      } else if (effectiveSourceKind === 'crm_order' && rawOrderId === effectiveOrderId) {
        throw new DomainError('NOT_FOUND', 404, 'Referenced sales order not found');
      }
    }
  }
  const legalEntityId = await resolveProposalLegalEntity(ctx, resolvedEntityId, actorCtx);
  const prepared = await ctx.run<{
    kind: string;
    command: string;
    title: string;
    payload: Record<string, unknown>;
  }>('sign.flow.propose_draft', {
    actingUserId: input.actingUserId,
    payload: validatedPayload,
    ...(input.title ? { title: input.title } : {}),
    crmContext: {
      partyId,
      dealAmount,
      dealCurrency,
      quoteTotal,
      quoteCurrency,
      quoteIsExplicit,
    },
  });
  return {
    kind: prepared.kind,
    title: input.title ?? prepared.title,
    payload: prepared.payload,
    legalEntityId,
  };
}

async function prepareFlowPaymentReminderProposal(
  ctx: CommandContext,
  input: {
    flowId: string;
    flowRunId: string;
    actingUserId: string;
    command: FlowProposalAction;
    title?: string | undefined;
    payload: Record<string, unknown>;
    legalEntityId?: string | null | undefined;
    tainted: boolean;
  },
  actorCtx: AutomationActorContext,
): Promise<FlowPreparedProposal> {
  const raw = input.payload;
  const rawEntity = isUuid(raw.legalEntityId) ? raw.legalEntityId : null;
  assertRecordEntityMatchesFlowScope(rawEntity, input.legalEntityId);
  const legalEntityId = await resolveProposalLegalEntity(
    ctx,
    rawEntity ?? input.legalEntityId,
    actorCtx,
  );

  const directParsed = zPaymentReminderSend.safeParse(raw);
  if (directParsed.success) {
    if (directParsed.data.channel === 'zalo_oa') {
      throw new DomainError(
        'VALIDATION',
        422,
        'Flow payment reminders currently support email only',
      );
    }
    const { rows: partyRows } = await sql<{ id: string; email: string | null }>`
      SELECT pt.id, pt.email
      FROM ludy_kernel.party pt0
      JOIN ludy_kernel.party pt
        ON pt.org_id = pt0.org_id
       AND pt.id = COALESCE(pt0.duplicate_of, pt0.id)
      WHERE pt0.org_id = ${ctx.orgId}::uuid
        AND pt0.id = ${directParsed.data.partyId}::uuid
      LIMIT 1
    `.execute(ctx.trx);
    const party = partyRows[0];
    if (!party) {
      throw new DomainError('NOT_FOUND', 404, 'Target customer party not found');
    }
    const parsedEmail = z.string().trim().toLowerCase().pipe(z.email().max(320)).safeParse(party.email ?? '');
    if (!parsedEmail.success) {
      throw new DomainError(
        'CUSTOMER_EMAIL_REQUIRED',
        409,
        'Customer does not have a valid email address for payment reminder',
      );
    }
    const normalizedEmail = parsedEmail.data;
    if (
      directParsed.data.expectedRecipientEmail !== undefined &&
      directParsed.data.expectedRecipientEmail !== normalizedEmail
    ) {
      throw new DomainError(
        'REMINDER_RECIPIENT_CHANGED',
        409,
        'Customer email changed from expected recipient email',
      );
    }
    return {
      kind: 'finance.payment_reminder_send',
      title: input.title ?? 'Flow: Send overdue payment reminder',
      payload: {
        ...directParsed.data,
        legalEntityId,
        expectedRecipientEmail: normalizedEmail,
        ...(input.tainted ? { aiLead: true, aiClosing: true } : {}),
      },
      legalEntityId,
    };
  }

  if (!isUuid(raw.partyId)) {
    throw new DomainError('VALIDATION', 422, 'Payment reminder proposal requires partyId');
  }
  if (!ctx.command('finance.flow.prepare_payment_reminder')) {
    throw new DomainError('MODULE_OFF', 403, 'Finance module is not installed');
  }
  let requestedExpectedEmail: string | undefined;
  if (raw.expectedRecipientEmail !== undefined && raw.expectedRecipientEmail !== null) {
    const parsedExpected = z
      .string()
      .trim()
      .toLowerCase()
      .pipe(z.email().max(320))
      .safeParse(raw.expectedRecipientEmail);
    if (!parsedExpected.success) {
      throw new DomainError('VALIDATION', 422, 'Invalid expectedRecipientEmail on payment reminder proposal');
    }
    requestedExpectedEmail = parsedExpected.data;
  }
  const prepared = await ctx.run<Record<string, unknown> & { legalEntityId: string }>(
    'finance.flow.prepare_payment_reminder',
    {
      partyId: raw.partyId,
      legalEntityId,
      ...(raw.stage === 'overdue' || raw.stage === 'due' || raw.stage === 'pre_due_3d'
        ? { stage: raw.stage }
        : {}),
      channel: 'email',
      ...(typeof raw.subject === 'string' && raw.subject.trim().length > 0
        ? { subject: raw.subject.slice(0, PAYMENT_REMINDER_SUBJECT_MAX) }
        : {}),
      ...(typeof raw.greeting === 'string' && raw.greeting.trim().length > 0
        ? { greeting: raw.greeting.slice(0, PAYMENT_REMINDER_TEXT_MAX) }
        : {}),
      ...(typeof raw.lead === 'string' && raw.lead.trim().length > 0
        ? { lead: raw.lead.slice(0, PAYMENT_REMINDER_TEXT_MAX) }
        : {}),
      ...(typeof raw.closing === 'string' && raw.closing.trim().length > 0
        ? { closing: raw.closing.slice(0, PAYMENT_REMINDER_TEXT_MAX) }
        : {}),
      ...(raw.payToId === null || isUuid(raw.payToId) ? { payToId: raw.payToId } : {}),
      ...(requestedExpectedEmail !== undefined ? { expectedRecipientEmail: requestedExpectedEmail } : {}),
      aiLead: input.tainted,
      aiClosing: input.tainted,
    },
  );
  return {
    kind: 'finance.payment_reminder_send',
    title: input.title ?? 'Flow: Send overdue payment reminder',
    payload: prepared,
    legalEntityId: prepared.legalEntityId,
  };
}

async function prepareFlowAdsCampaignLaunchProposal(
  ctx: CommandContext,
  input: {
    flowId: string;
    flowRunId: string;
    actingUserId: string;
    command: FlowProposalAction;
    title?: string | undefined;
    payload: Record<string, unknown>;
    legalEntityId?: string | null | undefined;
    tainted: boolean;
  },
  actorCtx: AutomationActorContext,
): Promise<FlowPreparedProposal> {
  const parsed = zAdsCampaignLaunchPayload.safeParse(input.payload);
  if (!parsed.success) {
    // Template #12 passes { postId, variantId } (or a flow may pass { draftId }): never invent
    // ad spend automatically; locate an existing human-authored draft and delegate to
    // ads.campaign.flow_prepare_launch so caps, planHash, revision, and origin are validated identically.
    const draftIdFromPayload = isUuid(input.payload.draftId) ? input.payload.draftId : null;
    const postIdFromPayload = isUuid(input.payload.postId) ? input.payload.postId : null;
    if (!draftIdFromPayload && !postIdFromPayload) {
      throw new DomainError('VALIDATION', 422, 'Invalid ads campaign launch proposal payload');
    }
    if (actorCtx.role !== 'owner' && actorCtx.role !== 'admin') {
      throw new DomainError('FORBIDDEN', 403, 'Only an owner or admin may prepare an ad campaign launch');
    }
    const linkedDraft = draftIdFromPayload
      ? await ctx.trx
          .selectFrom('ludy_ads.ad_campaign_draft as d')
          .innerJoin('ludy_ads.ad_account as a', (join) =>
            join.onRef('a.org_id', '=', 'd.org_id').onRef('a.id', '=', 'd.ad_account_id'),
          )
          .select(['d.id', 'a.legal_entity_id as account_legal_entity_id', 'd.name'])
          .where('d.org_id', '=', ctx.orgId)
          .where('d.id', '=', draftIdFromPayload)
          .where('d.status', '=', 'draft')
          .executeTakeFirst()
      : await ctx.trx
          .selectFrom('ludy_ads.ad_campaign_draft as d')
          .innerJoin('ludy_ads.ad_account as a', (join) =>
            join.onRef('a.org_id', '=', 'd.org_id').onRef('a.id', '=', 'd.ad_account_id'),
          )
          .select(['d.id', 'a.legal_entity_id as account_legal_entity_id', 'd.name'])
          .where('d.org_id', '=', ctx.orgId)
          .where('d.source_post_id', '=', postIdFromPayload!)
          .where('d.status', '=', 'draft')
          .orderBy('d.created_at', 'desc')
          .executeTakeFirst();
    if (!linkedDraft) {
      throw new DomainError(
        'AD_DRAFT_REQUIRED',
        422,
        'Create an ad campaign draft for this post before launching a boost proposal',
      );
    }
    // Enforce flow entity scope and acting-user entity access against the LIVE ad_account legal_entity_id
    // (matching prepareLaunchOf / ads.campaign.launch approval checks) before preparing the launch payload.
    assertRecordEntityMatchesFlowScope(linkedDraft.account_legal_entity_id, input.legalEntityId);
    await resolveProposalLegalEntity(ctx, linkedDraft.account_legal_entity_id, actorCtx);
    const prepared = await ctx.run<{
      kind: string;
      title: string;
      payload: Record<string, unknown>;
      legalEntityId: string;
    }>('ads.campaign.flow_prepare_launch', { draftId: linkedDraft.id });
    assertRecordEntityMatchesFlowScope(prepared.legalEntityId, input.legalEntityId);
    const legalEntityId = await resolveProposalLegalEntity(ctx, prepared.legalEntityId, actorCtx);
    return {
      kind: ADS_CAMPAIGN_LAUNCH_KIND,
      title: input.title ?? prepared.title,
      payload: prepared.payload,
      legalEntityId,
    };
  }
  const draft = await ctx.trx
    .selectFrom('ludy_ads.ad_campaign_draft as d')
    .innerJoin('ludy_ads.ad_account as a', (join) =>
      join.onRef('a.org_id', '=', 'd.org_id').onRef('a.id', '=', 'd.ad_account_id'),
    )
    .select(['d.id', 'a.legal_entity_id as account_legal_entity_id', 'd.name'])
    .where('d.org_id', '=', ctx.orgId)
    .where('d.id', '=', parsed.data.draftId)
    .executeTakeFirst();
  if (!draft) {
    throw new DomainError('NOT_FOUND', 404, 'Target ad campaign draft not found');
  }
  assertRecordEntityMatchesFlowScope(draft.account_legal_entity_id, input.legalEntityId);
  const legalEntityId = await resolveProposalLegalEntity(ctx, draft.account_legal_entity_id, actorCtx);
  return {
    kind: ADS_CAMPAIGN_LAUNCH_KIND,
    title: input.title ?? `Flow: Launch ad campaign ${draft.name}`,
    payload: parsed.data as Record<string, unknown>,
    legalEntityId,
  };
}

const zFlowProposalRequestInput = z.strictObject({
  flowId: zId,
  flowRunId: zId,
  actingUserId: zId,
  triggerActorUserId: zId.nullable().optional(),
  command: z.enum(FLOW_PROPOSAL_ACTIONS),
  title: z.string().trim().min(1).max(200).optional(),
  payload: z.record(z.string(), z.unknown()),
  legalEntityId: zId.nullable().optional(),
  tainted: z.boolean().default(false),
});

async function resolveRunLineageUserActors(
  trx: Transaction<Database>,
  orgId: string,
  runId: string,
  fallbackTriggerActorId?: string | null,
): Promise<{ triggerActorIds: string[]; lineageFlowIds: string[]; lineageActingUserIds: string[] }> {
  const { rows: runLineage } = await sql<{
    flow_id: string;
    acting_user_id: string;
    trigger_event_id: string;
    causation_root_event_id: string;
  }>`
    WITH RECURSIVE rchain (id, flow_id, acting_user_id, trigger_event_id, causation_root_event_id, causation_parent_run_id, depth) AS (
      SELECT r.id, r.flow_id, r.acting_user_id, r.trigger_event_id, r.causation_root_event_id, r.causation_parent_run_id, 0
      FROM ludy_kernel.automation_flow_run r
      WHERE r.org_id = ${orgId}::uuid AND r.id = ${runId}::uuid
      UNION ALL
      SELECT p.id, p.flow_id, p.acting_user_id, p.trigger_event_id, p.causation_root_event_id, p.causation_parent_run_id, rc.depth + 1
      FROM rchain rc
      JOIN ludy_kernel.automation_flow_run p ON p.org_id = ${orgId}::uuid AND p.id = rc.causation_parent_run_id
      WHERE rc.depth < 5
    )
    SELECT flow_id, acting_user_id, trigger_event_id, causation_root_event_id FROM rchain`.execute(trx);

  const eventIds = new Set<string>();
  const lineageFlowIds = new Set<string>();
  const lineageActingUserIds = new Set<string>();
  for (const rl of runLineage) {
    lineageFlowIds.add(rl.flow_id);
    lineageActingUserIds.add(rl.acting_user_id);
    eventIds.add(rl.trigger_event_id);
    eventIds.add(rl.causation_root_event_id);
  }

  const triggerActorIds = new Set<string>();
  if (isUuid(fallbackTriggerActorId)) {
    triggerActorIds.add(fallbackTriggerActorId);
  }
  if (eventIds.size > 0) {
    const outboxActors = await trx
      .selectFrom('ludy_kernel.outbox_event')
      .select('actor_id')
      .where('org_id', '=', orgId)
      .where('id', 'in', [...eventIds])
      .where('actor_type', '=', 'user')
      .where('actor_id', 'is not', null)
      .execute();
    for (const row of outboxActors) {
      if (row.actor_id) triggerActorIds.add(row.actor_id);
    }
  }

  return {
    triggerActorIds: [...triggerActorIds],
    lineageFlowIds: [...lineageFlowIds],
    lineageActingUserIds: [...lineageActingUserIds],
  };
}

const FLOW_RECURRING_RUN_KEY_RE = /^sched:[0-9a-f-]{36}:rec:([0-9a-f]{32}):(20\d{2}-(?:0[1-9]|1[0-2]))(?::r\d+)?$/i;

function compactHexToUuid(hex: string): string {
  const h = hex.toLowerCase();
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
}

async function prepareFinanceVoucherProposal(
  ctx: CommandContext,
  input: z.infer<typeof zFlowProposalRequestInput>,
  actorCtx: AutomationActorContext,
): Promise<FlowPreparedProposal> {
  const payloadEntity = isUuid(input.payload.legalEntityId) ? input.payload.legalEntityId : null;
  assertRecordEntityMatchesFlowScope(payloadEntity, input.legalEntityId);
  const legalEntityId = await resolveProposalLegalEntity(
    ctx,
    payloadEntity ?? input.legalEntityId,
    actorCtx,
  );
  // Strip recurring-flow linkage fields before zCashVoucherRequest validation, and normalize empty
  // interpolated partyId strings to omitted so bills without a supplier pass validation cleanly.
  let rawTemplateId =
    typeof input.payload.templateId === 'string' && input.payload.templateId.trim().length > 0
      ? input.payload.templateId.trim()
      : null;
  let rawMonth =
    typeof input.payload.month === 'string' && input.payload.month.trim().length > 0
      ? input.payload.month.trim()
      : null;
  // Derive recurring template linkage from the verified flow run when a custom finance.recurring_expense.due
  // step omits templateId or month (and verify consistency if either field was supplied).
  const flowRunMeta = await ctx.trx
    .selectFrom('ludy_kernel.automation_flow_run')
    .select(['trigger_event_type', 'idempotency_key'])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', input.flowRunId)
    .executeTakeFirst();
  if (flowRunMeta?.trigger_event_type === 'finance.recurring_expense.due') {
    const keyMatch = FLOW_RECURRING_RUN_KEY_RE.exec(flowRunMeta.idempotency_key);
    const runTemplateId = keyMatch ? compactHexToUuid(keyMatch[1]!) : null;
    const runMonth = keyMatch ? keyMatch[2]! : null;
    if (runTemplateId && rawTemplateId && rawTemplateId.toLowerCase() !== runTemplateId.toLowerCase()) {
      throw new DomainError('VALIDATION', 422, 'Recurring expense templateId does not match the triggering flow run');
    }
    if (runMonth && rawMonth && rawMonth !== runMonth) {
      throw new DomainError('VALIDATION', 422, 'Recurring expense month does not match the triggering flow run');
    }
    if (!rawTemplateId && runTemplateId) rawTemplateId = runTemplateId;
    if (!rawMonth && runMonth) rawMonth = runMonth;
    if (keyMatch && (!rawTemplateId || !rawMonth)) {
      throw new DomainError('VALIDATION', 422, 'Missing recurring expense linkage metadata for recurring trigger flow');
    }
  }
  let recurringGeneration: FlowPreparedProposal['recurringGeneration'];
  const sanitizedPayload: Record<string, unknown> = { ...input.payload };
  delete sanitizedPayload.templateId;
  delete sanitizedPayload.month;
  if (sanitizedPayload.partyId === '' || sanitizedPayload.partyId === null) {
    delete sanitizedPayload.partyId;
  }

  if (rawTemplateId !== null || rawMonth !== null) {
    if (!isUuid(rawTemplateId) || !rawMonth || !FLOW_PERIOD_YM_RE.test(rawMonth)) {
      throw new DomainError('VALIDATION', 422, 'Invalid recurring expense linkage metadata');
    }
    const tpl = await ctx.trx
      .selectFrom('ludy_finance.recurring_expense_template')
      .select(['id', 'legal_entity_id', 'active', 'cost_object_kind', 'cost_object_code', 'created_by', 'editor_user_ids'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', rawTemplateId)
      .executeTakeFirst();
    if (!tpl || !tpl.active) {
      throw new DomainError('NOT_FOUND', 404, 'Recurring expense template not found or inactive');
    }
    assertRecordEntityMatchesFlowScope(tpl.legal_entity_id, legalEntityId);
    if (tpl.cost_object_kind && tpl.cost_object_code && sanitizedPayload.costObject === undefined) {
      const costObj = { kind: tpl.cost_object_kind, code: tpl.cost_object_code };
      sanitizedPayload.costObject = costObj;
      if (Array.isArray(sanitizedPayload.lines)) {
        sanitizedPayload.lines = sanitizedPayload.lines.map((line) =>
          line && typeof line === 'object' && !('costObject' in line)
            ? { ...(line as Record<string, unknown>), costObject: costObj }
            : line,
        );
      }
    }
    await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`finance.recurring_expense_generation:${ctx.orgId}:${tpl.legal_entity_id}:${rawMonth}`}, 0))`.execute(
      ctx.trx,
    );
    const { rows: blocking } = await sql<{ proposal_id: string }>`
      SELECT g.proposal_id
      FROM ludy_finance.recurring_expense_generation g
      INNER JOIN ludy_kernel.proposal pr
        ON pr.org_id = g.org_id AND pr.id = g.proposal_id
      WHERE g.org_id = ${ctx.orgId}::uuid
        AND g.legal_entity_id = ${tpl.legal_entity_id}::uuid
        AND g.template_id = ${tpl.id}::uuid
        AND g.period_ym = ${rawMonth}
        AND pr.source_flow_run_id IS DISTINCT FROM ${input.flowRunId}::uuid
        AND pr.status IN (${sql.join(FLOW_RECURRING_BLOCKING_STATUSES)})
      LIMIT 1`.execute(ctx.trx);
    if (blocking[0]) {
      throw new DomainError(
        'RECURRING_ALREADY_GENERATED',
        409,
        'A pending or posted voucher proposal already exists for this recurring expense template and month',
      );
    }
    const templateEditorIds = Array.from(
      new Set([
        ...(tpl.created_by ? [tpl.created_by] : []),
        ...(tpl.editor_user_ids ?? []),
      ]),
    );
    recurringGeneration = {
      templateId: tpl.id,
      month: rawMonth,
      legalEntityId: tpl.legal_entity_id,
      templateEditorIds,
    };
  }

  const candidate = { ...sanitizedPayload, legalEntityId };
  let parsed = zCashVoucherRequest.safeParse(candidate);
  if (!parsed.success) {
    // Support starter-template shorthand ({ type, cashAccount, amount, intentId?, partyId?, description? })
    // by synthesizing a strict zCashVoucherRequest verified through finance.flow.prepare_voucher.
    const rawAmount =
      typeof input.payload.amount === 'string' && input.payload.amount.trim().length > 0
        ? input.payload.amount.trim()
        : null;
    if (rawAmount !== null) {
      let amountDec: ReturnType<typeof money> | null = null;
      try {
        const d = money(rawAmount);
        if (d.gt(0)) amountDec = d;
      } catch {
        amountDec = null;
      }
      if (amountDec) {
        let resolvedPartyId = isUuid(input.payload.partyId) ? input.payload.partyId : null;
        let resolvedPaidAt: Date | string | null = null;
        if (isUuid(input.payload.eventId)) {
          const eventRow = await ctx.trx
            .selectFrom('ludy_finance.payment_collection_webhook_event')
            .select(['paid_at', 'intent_id'])
            .where('org_id', '=', ctx.orgId)
            .where('id', '=', input.payload.eventId)
            .executeTakeFirst();
          if (eventRow?.paid_at) {
            resolvedPaidAt = eventRow.paid_at;
          }
          if (!resolvedPartyId && eventRow?.intent_id) {
            const intentRow = await ctx.trx
              .selectFrom('ludy_finance.payment_collection_intent')
              .select(['party_id', 'paid_at'])
              .where('org_id', '=', ctx.orgId)
              .where('id', '=', eventRow.intent_id)
              .executeTakeFirst();
            if (intentRow?.party_id) {
              resolvedPartyId = intentRow.party_id;
            }
            if (!resolvedPaidAt && intentRow?.paid_at) {
              resolvedPaidAt = intentRow.paid_at;
            }
          }
        }
        if ((!resolvedPartyId || !resolvedPaidAt) && isUuid(input.payload.intentId)) {
          const intentRow = await ctx.trx
            .selectFrom('ludy_finance.payment_collection_intent')
            .select(['party_id', 'paid_at'])
            .where('org_id', '=', ctx.orgId)
            .where('id', '=', input.payload.intentId)
            .executeTakeFirst();
          if (!resolvedPartyId && intentRow?.party_id) {
            resolvedPartyId = intentRow.party_id;
          }
          if (!resolvedPaidAt && intentRow?.paid_at) {
            resolvedPaidAt = intentRow.paid_at;
          }
        }
        const rawType = typeof input.payload.type === 'string' ? input.payload.type : 'bank_credit';
        const defaultCashAccount =
          rawType === 'cash_receipt' || rawType === 'cash_payment' ? '1111' : '1121';
        const rawCashAccount =
          typeof input.payload.cashAccount === 'string' && input.payload.cashAccount.trim().length > 0
            ? input.payload.cashAccount.trim()
            : defaultCashAccount;
        const rawDesc =
          typeof input.payload.description === 'string' && input.payload.description.trim().length > 0
            ? input.payload.description.trim()
            : typeof input.payload.memo === 'string' && input.payload.memo.trim().length > 0
              ? input.payload.memo.trim()
              : (input.title?.trim() || 'Thu tiền tự động');
        const resolvedPaidDate =
          resolvedPaidAt !== null
            ? vietnamDateIso(resolvedPaidAt instanceof Date ? resolvedPaidAt : new Date(resolvedPaidAt))
            : null;
        const dateStr =
          typeof input.payload.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(input.payload.date.trim())
            ? input.payload.date.trim()
            : (resolvedPaidDate ?? vietnamDateIso(ctx.now));
        const isCollectionFallback =
          isUuid(input.payload.eventId) || isUuid(input.payload.intentId);
        const synthesized = {
          type: rawType,
          date: dateStr,
          cashAccount: rawCashAccount,
          ...(resolvedPartyId ? { partyId: resolvedPartyId } : {}),
          description: rawDesc.slice(0, 300),
          lines: [
            {
              account: resolvedPartyId ? '131' : isCollectionFallback ? '3388' : '511',
              amount: amountDec.toFixed(),
            },
          ],
          legalEntityId,
        };
        parsed = zCashVoucherRequest.safeParse(synthesized);
      }
    }
  }
  if (!parsed.success) {
    throw new DomainError('VALIDATION', 422, 'Invalid finance voucher proposal payload');
  }
  if (!ctx.command('finance.flow.prepare_voucher')) {
    throw new DomainError('MODULE_OFF', 403, 'Finance module is not installed');
  }
  const prepared = await ctx.run<{
    kind: string;
    command: string;
    title: string;
    payload: Record<string, unknown>;
  }>('finance.flow.prepare_voucher', {
    actingUserId: input.actingUserId,
    request: parsed.data,
  });
  return {
    kind: prepared.kind,
    title: input.title ?? prepared.title,
    payload: prepared.payload,
    legalEntityId,
    ...(recurringGeneration ? { recurringGeneration } : {}),
  };
}

export const flowProposalRequest = defineCommand({
  name: 'kernel.proposal.request_from_flow',
  input: zFlowProposalRequestInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  target: (input) => ({ type: 'kernel.automation_flow', id: input.flowId }),
  handler: async (ctx, input) => {
    if (ctx.actor.type !== 'system') {
      throw new DomainError('FORBIDDEN', 403, 'Only the system actor may request flow proposals');
    }
    const actorCtx = await assertAutomationActor(
      ctx,
      input.actingUserId,
      ADMIN_ROLES,
      input.legalEntityId ?? null,
    );
    const flowAuthorRow = await ctx.trx
      .selectFrom('ludy_kernel.automation_flow')
      .select(['created_by', 'updated_by', 'logic_author_ids'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.flowId)
      .executeTakeFirst();
    if (!flowAuthorRow) {
      throw new DomainError('NOT_FOUND', 404, 'Source flow not found');
    }
    if (!PROPOSAL_ACTION_SET.has(input.command) || !hasApprovalPolicy(input.command)) {
      throw new DomainError(
        'ACTION_NOT_ALLOWED',
        422,
        `Proposal command '${input.command}' has no active approval policy`,
      );
    }
    let prepared: FlowPreparedProposal;
    if (input.command === 'finance.voucher.record') {
      prepared = await prepareFinanceVoucherProposal(ctx, input, actorCtx);
    } else if (input.command === 'finance.payment_reminder.send_approved') {
      prepared = await prepareFlowPaymentReminderProposal(ctx, input, actorCtx);
    } else if (input.command === 'ads.campaign.launch') {
      prepared = await prepareFlowAdsCampaignLaunchProposal(ctx, input, actorCtx);
    } else if (input.command === SIGN_FLOW_DRAFT_COMMAND) {
      prepared = await prepareFlowSignDraftProposal(ctx, input, actorCtx);
    } else {
      const preparer = FLOW_PROPOSAL_PREPARERS[input.command];
      if (!preparer) {
        throw new DomainError(
          'ACTION_NOT_ALLOWED',
          422,
          `Proposal preparer for '${input.command}' is not available`,
        );
      }
      prepared = await preparer(ctx, input, actorCtx);
    }
    const eligible = await eligibleApprovers(ctx.trx, ctx.orgId, input.command);
    let proposalAuthors = addAuthor([actorRef(ctx.actor)], { type: 'user', id: input.actingUserId });
    if (flowAuthorRow.created_by) {
      proposalAuthors = addAuthor(proposalAuthors, { type: 'user', id: flowAuthorRow.created_by });
    }
    if (flowAuthorRow.updated_by) {
      proposalAuthors = addAuthor(proposalAuthors, { type: 'user', id: flowAuthorRow.updated_by });
    }
    for (const authorId of flowAuthorRow.logic_author_ids ?? []) {
      proposalAuthors = addAuthor(proposalAuthors, { type: 'user', id: authorId });
    }
    const runLineage = await resolveRunLineageUserActors(
      ctx.trx,
      ctx.orgId,
      input.flowRunId,
      input.triggerActorUserId,
    );
    for (const actorId of runLineage.triggerActorIds) {
      proposalAuthors = addAuthor(proposalAuthors, { type: 'user', id: actorId });
    }
    for (const actingId of runLineage.lineageActingUserIds) {
      proposalAuthors = addAuthor(proposalAuthors, { type: 'user', id: actingId });
    }
    const parentFlowIds = runLineage.lineageFlowIds.filter((fid) => fid !== input.flowId);
    if (parentFlowIds.length > 0) {
      const parentFlows = await ctx.trx
        .selectFrom('ludy_kernel.automation_flow')
        .select(['created_by', 'updated_by', 'enabled_by', 'logic_author_ids'])
        .where('org_id', '=', ctx.orgId)
        .where('id', 'in', parentFlowIds)
        .execute();
      for (const pf of parentFlows) {
        if (pf.created_by) proposalAuthors = addAuthor(proposalAuthors, { type: 'user', id: pf.created_by });
        if (pf.updated_by) proposalAuthors = addAuthor(proposalAuthors, { type: 'user', id: pf.updated_by });
        if (pf.enabled_by) proposalAuthors = addAuthor(proposalAuthors, { type: 'user', id: pf.enabled_by });
        for (const aid of pf.logic_author_ids ?? []) {
          proposalAuthors = addAuthor(proposalAuthors, { type: 'user', id: aid });
        }
      }
    }
    if (prepared.recurringGeneration) {
      for (const editorId of prepared.recurringGeneration.templateEditorIds) {
        proposalAuthors = addAuthor(proposalAuthors, { type: 'user', id: editorId });
      }
    }
    const proposal = await ctx.trx
      .insertInto('ludy_kernel.proposal')
      .values({
        org_id: ctx.orgId,
        kind: prepared.kind,
        command: input.command,
        title: prepared.title,
        payload: JSON.stringify(prepared.payload),
        eligible_approvers: eligible,
        authors: JSON.stringify(proposalAuthors),
        legal_entity_id: prepared.legalEntityId,
        tainted: input.tainted,
        source_flow_id: input.flowId,
        source_flow_run_id: input.flowRunId,
      })
      .returning('id')
      .executeTakeFirstOrThrow();

    if (prepared.recurringGeneration) {
      await ctx.trx
        .insertInto('ludy_finance.recurring_expense_generation')
        .values({
          org_id: ctx.orgId,
          legal_entity_id: prepared.recurringGeneration.legalEntityId,
          template_id: prepared.recurringGeneration.templateId,
          period_ym: prepared.recurringGeneration.month,
          proposal_id: proposal.id,
          created_by: input.actingUserId,
        })
        .execute();
    }

    ctx.audit({
      proposal_id: proposal.id,
      proposal_command: input.command,
      flowId: input.flowId,
      flowRunId: input.flowRunId,
      actingUserId: input.actingUserId,
      tainted: input.tainted,
    });
    await ctx.activity('kernel.proposal', proposal.id, 'proposal.created', 'Ludy Flow queued a proposal');
    await ctx.emit('kernel.proposal.created', { proposalId: proposal.id, kind: prepared.kind });
    return { proposalId: proposal.id, kind: prepared.kind };
  },
});

// --- Trigger Hydration & Confidentiality / Legal-Entity Guards ---

type FlowRestrictedSource =
  | { readonly kind: 'project'; readonly projectId: string; readonly ownerUserId: string | null }
  | { readonly kind: 'meeting'; readonly meetingId: string }
  | {
      readonly kind: 'envelope';
      readonly envelopeId: string;
      readonly sourceKind: string | null;
      readonly sourceId: string | null;
      readonly status: string;
      readonly isHrContract: boolean;
      readonly isPrivateRetained: boolean;
      readonly createdBy: string | null;
      readonly retainedReaderIds: readonly string[];
    };

interface HydratedTriggerOk {
  readonly ok: true;
  readonly values: Readonly<Record<string, unknown>>;
  readonly recordEntityId: string | null;
  readonly confidential: boolean;
  readonly restrictedSource?: FlowRestrictedSource | null;
}

async function audienceAuthorizedForRestrictedSource(
  trx: Transaction<Database>,
  orgId: string,
  audienceUserIds: readonly string[],
  restrictedSource: FlowRestrictedSource | null | undefined,
  confidential: boolean,
): Promise<boolean> {
  if (!confidential && !restrictedSource) return true;
  if (!restrictedSource) return false;
  if (audienceUserIds.length === 0) return false;

  if (restrictedSource.kind === 'project') {
    const { rows } = await sql<{ user_id: string }>`
      SELECT u.user_id
      FROM pg_catalog.unnest(${sql.val([...audienceUserIds])}::uuid[]) AS u(user_id)
      WHERE (${restrictedSource.ownerUserId}::uuid IS NULL OR u.user_id <> ${restrictedSource.ownerUserId}::uuid)
        AND NOT EXISTS (
          SELECT 1
          FROM ludy_projects.project_member pm
          WHERE pm.org_id = ${orgId}::uuid
            AND pm.project_id = ${restrictedSource.projectId}::uuid
            AND pm.user_id = u.user_id
        )
        AND NOT EXISTS (
          SELECT 1
          FROM ludy_kernel.tenant_member tm
          WHERE tm.org_id = ${orgId}::uuid
            AND tm.user_id = u.user_id
            AND tm.role IN ('owner', 'admin')
        )
      LIMIT 1
    `.execute(trx);
    return rows.length === 0;
  }

  if (restrictedSource.kind === 'meeting') {
    const { rows } = await sql<{ user_id: string }>`
      SELECT u.user_id
      FROM pg_catalog.unnest(${sql.val([...audienceUserIds])}::uuid[]) AS u(user_id)
      WHERE NOT EXISTS (
        SELECT 1
        FROM ludy_kernel.automation_meeting_snapshot(${restrictedSource.meetingId}::uuid, u.user_id)
      )
      LIMIT 1
    `.execute(trx);
    return rows.length === 0;
  }

  if (restrictedSource.kind === 'envelope') {
    if (!restrictedSource.isPrivateRetained && !restrictedSource.isHrContract) return false;
    if (restrictedSource.isPrivateRetained) {
      if (restrictedSource.sourceKind === 'meeting_minutes') {
        if (restrictedSource.status === 'completed') {
          const allowedReaders = Array.from(
            new Set([
              ...(restrictedSource.createdBy ? [restrictedSource.createdBy] : []),
              ...restrictedSource.retainedReaderIds,
            ]),
          );
          const { rows } = await sql<{ user_id: string }>`
            SELECT u.user_id
            FROM pg_catalog.unnest(${sql.val([...audienceUserIds])}::uuid[]) AS u(user_id)
            WHERE NOT (u.user_id = ANY(${sql.val(allowedReaders)}::uuid[]))
              AND (
                ${restrictedSource.sourceId}::uuid IS NULL
                OR NOT EXISTS (
                  SELECT 1
                  FROM ludy_kernel.automation_meeting_snapshot(${restrictedSource.sourceId}::uuid, u.user_id)
                )
              )
            LIMIT 1
          `.execute(trx);
          if (rows.length > 0) return false;
        } else {
          if (!restrictedSource.sourceId) return false;
          const { rows } = await sql<{ user_id: string }>`
            SELECT u.user_id
            FROM pg_catalog.unnest(${sql.val([...audienceUserIds])}::uuid[]) AS u(user_id)
            WHERE NOT EXISTS (
              SELECT 1
              FROM ludy_kernel.automation_meeting_snapshot(${restrictedSource.sourceId}::uuid, u.user_id)
            )
            LIMIT 1
          `.execute(trx);
          if (rows.length > 0) return false;
        }
      } else {
        const allowedReaders = Array.from(
          new Set([
            ...(restrictedSource.createdBy ? [restrictedSource.createdBy] : []),
            ...restrictedSource.retainedReaderIds,
          ]),
        );
        if (allowedReaders.length === 0) return false;
        const { rows } = await sql<{ user_id: string }>`
          SELECT u.user_id
          FROM pg_catalog.unnest(${sql.val([...audienceUserIds])}::uuid[]) AS u(user_id)
          WHERE NOT (u.user_id = ANY(${sql.val(allowedReaders)}::uuid[]))
          LIMIT 1
        `.execute(trx);
        if (rows.length > 0) return false;
      }
    }
    if (restrictedSource.isHrContract) {
      const { rows } = await sql<{ user_id: string }>`
        SELECT u.user_id
        FROM pg_catalog.unnest(${sql.val([...audienceUserIds])}::uuid[]) AS u(user_id)
        WHERE (${restrictedSource.createdBy}::uuid IS NULL OR u.user_id <> ${restrictedSource.createdBy}::uuid)
          AND NOT EXISTS (
            SELECT 1
            FROM ludy_kernel.tenant_member tm
            WHERE tm.org_id = ${orgId}::uuid
              AND tm.user_id = u.user_id
              AND tm.role IN ('owner', 'admin')
          )
        LIMIT 1
      `.execute(trx);
      if (rows.length > 0) return false;
    }
    return true;
  }

  return false;
}

async function channelAllowsRestrictedSource(
  trx: Transaction<Database>,
  orgId: string,
  channelId: string,
  channelKind: string,
  restrictedSource: FlowRestrictedSource | null | undefined,
  confidential: boolean,
): Promise<boolean> {
  if (!confidential && !restrictedSource) return true;
  // Never post private/restricted source records to a public Messenger channel (#13631).
  if (channelKind !== 'private' && channelKind !== 'dm') return false;
  const members = await trx
    .selectFrom('ludy_messenger.channel_member')
    .select('user_id')
    .where('org_id', '=', orgId)
    .where('channel_id', '=', channelId)
    .execute();
  const audience = Array.from(new Set(members.map((m) => m.user_id)));
  return audienceAuthorizedForRestrictedSource(trx, orgId, audience, restrictedSource, confidential);
}

async function projectAllowsRestrictedSource(
  trx: Transaction<Database>,
  orgId: string,
  targetProjectId: string,
  restrictedSource: FlowRestrictedSource | null | undefined,
  confidential: boolean,
): Promise<boolean> {
  if (!confidential && !restrictedSource) return true;
  const targetProject = await trx
    .selectFrom('ludy_projects.project')
    .select(['id', 'visibility', 'owner_user_id'])
    .where('org_id', '=', orgId)
    .where('id', '=', targetProjectId)
    .executeTakeFirst();
  // Never write private/restricted source records into an org-wide project (#13631).
  if (!targetProject || targetProject.visibility !== 'private') return false;
  // Under ADR-0056, every org owner/admin plus project owner and project_member can read a private project.
  const { rows } = await sql<{ user_id: string }>`
    SELECT DISTINCT user_id FROM (
      SELECT pm.user_id
      FROM ludy_projects.project_member pm
      WHERE pm.org_id = ${orgId}::uuid AND pm.project_id = ${targetProject.id}::uuid
      UNION
      SELECT tm.user_id
      FROM ludy_kernel.tenant_member tm
      WHERE tm.org_id = ${orgId}::uuid AND tm.role IN ('owner', 'admin')
      UNION
      SELECT ${targetProject.owner_user_id}::uuid AS user_id
      WHERE ${targetProject.owner_user_id}::uuid IS NOT NULL
    ) readers
  `.execute(trx);
  const audience = rows.map((r) => r.user_id);
  return audienceAuthorizedForRestrictedSource(trx, orgId, audience, restrictedSource, confidential);
}

interface HydratedTriggerBlocked {
  readonly ok: false;
  readonly reasonCode: string;
}

type HydratedTriggerResult = HydratedTriggerOk | HydratedTriggerBlocked;

const LEGACY_SIGN_ATTENTION_REASONS_BY_TEMPLATE: Readonly<Record<string, readonly SignAttentionReason[]>> = {
  sign_declined_or_change_request_recovery: ['declined', 'change_request_open'],
  sign_stuck_viewed_nudge: ['stuck_viewed'],
};

function conditionsReferenceField(conditions: FlowConditions, targetField: string): boolean {
  for (const item of conditions.rules) {
    if (item.kind === 'group') {
      if (item.rules.some((leaf) => leaf.field === targetField)) return true;
    } else if (item.field === targetField) {
      return true;
    }
  }
  return false;
}

function resolveSignAttentionAllowedReasons(
  conditions: FlowConditions,
  templateKey: string | null | undefined,
): SignAttentionReason[] {
  if (!conditionsReferenceField(conditions, 'envelope.reason')) {
    const legacy = templateKey ? LEGACY_SIGN_ATTENTION_REASONS_BY_TEMPLATE[templateKey] : undefined;
    return legacy ? [...legacy] : [...SIGN_ATTENTION_REASONS];
  }
  if (conditions.combinator !== 'and') {
    return [...SIGN_ATTENTION_REASONS];
  }
  let allowed = new Set<SignAttentionReason>(SIGN_ATTENTION_REASONS);
  for (const rule of conditions.rules) {
    if (rule.kind === 'group' || rule.field !== 'envelope.reason') continue;
    if (rule.op === 'eq' && typeof rule.value === 'string') {
      const normalized = normalizeSignAttentionReason(rule.value.normalize('NFC').toLowerCase());
      allowed = normalized && allowed.has(normalized) ? new Set([normalized]) : new Set();
    } else if (rule.op === 'in' && Array.isArray(rule.value)) {
      const next = new Set<SignAttentionReason>();
      for (const item of rule.value) {
        if (typeof item !== 'string') continue;
        const normalized = normalizeSignAttentionReason(item.normalize('NFC').toLowerCase());
        if (normalized && allowed.has(normalized)) next.add(normalized);
      }
      allowed = next;
    } else if (rule.op === 'neq' && typeof rule.value === 'string') {
      const normalized = normalizeSignAttentionReason(rule.value.normalize('NFC').toLowerCase());
      if (normalized) allowed.delete(normalized);
    } else if (rule.op === 'not_in' && Array.isArray(rule.value)) {
      for (const item of rule.value) {
        if (typeof item !== 'string') continue;
        const normalized = normalizeSignAttentionReason(item.normalize('NFC').toLowerCase());
        if (normalized) allowed.delete(normalized);
      }
    }
  }
  return [...allowed];
}

function flowSignStuckViewedFallbackDraft(
  triggerMap: ReadonlyMap<string, unknown>,
  language: 'vi' | 'en',
): { subject: string; body: string } {
  const envelopeId = String(triggerMap.get('envelope.id') ?? '');
  const bucket = String(triggerMap.get('envelope.bucket') ?? '');
  const rawDays = Number(triggerMap.get('envelope.daysSinceEvent') ?? 0);
  const days =
    Number.isFinite(rawDays) && rawDays >= 0
      ? Math.floor(rawDays)
      : Math.floor(SIGN_STUCK_VIEWED_HOURS / 24);
  if (language === 'en') {
    return {
      subject: bucket
        ? `Gentle reminder for viewed eSign envelope (${bucket})`
        : 'Gentle reminder for viewed eSign envelope',
      body: [
        'Hello,',
        '',
        `Envelope ${envelopeId} was opened at least ${SIGN_STUCK_VIEWED_HOURS} hours ago (${days} days since viewed) and has not been signed yet.`,
        'Please open Ludy eSign directly to review and follow up manually if the counterparty needs support or revisions.',
        '',
        '(Draft note only for human review; NOT auto-sent.)',
      ].join('\n'),
    };
  }
  return {
    subject: bucket
      ? `Nhắc nhẹ hồ sơ eSign đã xem chưa ký (${bucket})`
      : 'Nhắc nhẹ hồ sơ eSign đã xem chưa ký',
    body: [
      'Chào anh/chị,',
      '',
      `Hồ sơ eSign ${envelopeId} đã được mở xem hơn ${SIGN_STUCK_VIEWED_HOURS} giờ (${days} ngày kể từ lần xem) nhưng chưa hoàn tất ký.`,
      'Vui lòng mở trực tiếp Ludy eSign để kiểm tra và chủ động liên hệ nếu đối tác cần hỗ trợ hoặc điều chỉnh thông tin.',
      '',
      '(Bản nháp chờ người duyệt và gửi thủ công, KHÔNG tự động gửi.)',
    ].join('\n'),
  };
}

function entityAllowed(
  recordEntityId: string | null,
  flowLegalEntityId: string | null,
  actorCtx: AutomationActorContext,
): boolean {
  if (!recordEntityId) return true;
  if (flowLegalEntityId && recordEntityId.toLowerCase() !== flowLegalEntityId.toLowerCase()) {
    return false;
  }
  return actorHasEntityAccess(actorCtx, recordEntityId);
}

async function hydrateTriggerSnapshot(
  trx: Transaction<Database>,
  orgId: string,
  triggerEvent: FlowTriggerEvent,
  ref: NormalizedTriggerRef,
  actorCtx: AutomationActorContext,
  flowLegalEntityId: string | null,
  now: Date = new Date(),
  flowRunContext?: {
    readonly flowId: string;
    readonly currentIdempotencyKey?: string;
    readonly taxDeadlineCandidate?: FlowTaxDeadlineCandidateShape | null | 'module_disabled';
    readonly payableOverdueCandidate?: FlowOverduePayableCandidateShape | null | 'module_disabled';
    readonly advanceOverdueCandidate?: FlowOverdueAdvanceCandidateShape | null | 'module_disabled';
    readonly bankBalanceMismatchCandidate?: FlowBankBalanceMismatchCandidateShape | null | 'module_disabled';
    readonly stockLowCandidate?: FlowStockLowCandidateShape | null | 'module_disabled';
    readonly fxRevaluationCandidate?: FlowFxRevaluationCandidateShape | null | 'module_disabled';
    readonly depreciationDueCandidate?: FlowDepreciationDueCandidateShape | null | 'module_disabled';
    readonly recurringSalesDueCandidate?: FlowRecurringSalesDueCandidateShape | null | 'module_disabled';
    readonly stockLotExpiringCandidate?: FlowStockLotExpiringCandidateShape | null | 'module_disabled';
    readonly fctUnassessedCandidate?: FlowFctUnassessedDueCandidateShape | null | 'module_disabled';
    readonly missingInvoicesCandidate?: FlowMissingInvoicesCandidateShape | null | 'module_disabled';
    readonly documentRequestOverdueCandidate?: FlowDocumentRequestOverdueCandidateShape | null | 'module_disabled';
    readonly balanceConfirmationDisputedCandidate?: FlowBalanceConfirmationDisputedCandidateShape | null | 'module_disabled';
    readonly einvoiceNoticePendingCandidate?: FlowEinvoiceNoticePendingCandidateShape | null | 'module_disabled';
    readonly misaAmisPushAttentionCandidate?: FlowMisaAmisPushAttentionCandidateShape | null | 'module_disabled';
    readonly bankFeedSyncAttentionCandidate?: FlowBankFeedSyncAttentionCandidateShape | null | 'module_disabled';
    readonly einvoiceDraftHealthCandidate?: FlowEinvoiceDraftHealthCandidateShape | null | 'module_disabled';
    readonly stockCountDraftOverdueCandidate?: FlowStockCountDraftOverdueCandidateShape | null | 'module_disabled';
    readonly disbursementBatchAttentionCandidate?: FlowDisbursementBatchAttentionCandidateShape | null | 'module_disabled';
    readonly sealCertExpiringCandidate?: FlowSealCertExpiringCandidateShape | null | 'module_disabled';
    readonly scheduledSendMissedCandidate?: FlowScheduledSendMissedCandidateShape | null | 'module_disabled';
    readonly triggerConfig?: Readonly<Record<string, unknown>>;
  },
): Promise<HydratedTriggerResult> {
  const values: Record<string, unknown> = {};

  switch (triggerEvent) {
    case 'crm.deal.won':
    case 'crm.deal.stage_changed':
    case 'crm.deal.stale': {
      const dealId = ref.ids.dealId ?? ref.recordId;
      if (!dealId) return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      const deal = await trx
        .selectFrom('ludy_crm.deal')
        .select([
          'id',
          'amount',
          'currency',
          'stage_id',
          'owner_user_id',
          'party_id',
          'source_conversation_id',
          'closed_at',
          'updated_at',
        ])
        .where('org_id', '=', orgId)
        .where('id', '=', dealId)
        .executeTakeFirst();
      if (!deal) return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      if (triggerEvent === 'crm.deal.stale' && deal.closed_at !== null) {
        return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      }
      // For crm.deal.stage_changed, pin the immutable target stage from the queued outbox event
      // (falling back to live deal.stage_id only for legacy payloads lacking it) so rapid A -> B -> C
      // moves evaluate (A -> B) and (B -> C) accurately without skipping B or firing C twice.
      const eventToStageId =
        triggerEvent === 'crm.deal.stage_changed'
          ? (ref.ids.toStageId ?? ref.ids.stageId ?? null)
          : null;
      const effectiveStageId = eventToStageId ?? deal.stage_id;
      const stage = await trx
        .selectFrom('ludy_crm.pipeline_stage')
        .select(['id', 'kind'])
        .where('org_id', '=', orgId)
        .where('id', '=', effectiveStageId)
        .executeTakeFirst();
      const party = deal.party_id
        ? await trx
            .selectFrom('ludy_kernel.party')
            .select(['id', 'kind', 'tax_code'])
            .where('org_id', '=', orgId)
            .where('id', '=', deal.party_id)
            .executeTakeFirst()
        : undefined;
      values['deal.id'] = deal.id;
      values['deal.amount'] = deal.amount ?? '0';
      values['deal.currency'] = deal.currency ?? 'VND';
      values['deal.stageId'] = effectiveStageId;
      values['deal.stageKind'] = stage?.kind ?? ref.scalars.stageKind ?? null;
      values['deal.ownerUserId'] = deal.owner_user_id;
      if (ref.ids.fromStageId) values['deal.fromStageId'] = ref.ids.fromStageId;
      if (triggerEvent === 'crm.deal.stale') {
        // Always recompute live staleness from deal.updated_at so deals touched after the sweep are not misreported.
        const updatedMs = new Date(deal.updated_at).getTime();
        if (!Number.isNaN(updatedMs)) {
          values['deal.staleDays'] = Math.max(0, Math.floor((Date.now() - updatedMs) / 86_400_000));
        }
      } else if (ref.scalars.staleDays !== null && ref.scalars.staleDays !== undefined) {
        values['deal.staleDays'] = ref.scalars.staleDays;
      }
      if (triggerEvent === 'crm.deal.stale') {
        if (deal.source_conversation_id) {
          values['conversation.id'] = deal.source_conversation_id;
        } else if (deal.party_id) {
          const conv = await trx
            .selectFrom('ludy_kernel.conversation')
            .select('id')
            .where('org_id', '=', orgId)
            .where('party_id', '=', deal.party_id)
            .orderBy('updated_at', 'desc')
            .executeTakeFirst();
          if (conv) values['conversation.id'] = conv.id;
        }
      }
      if (party) {
        values['party.id'] = party.id;
        values['party.kind'] = party.kind;
        values['party.hasTaxCode'] = Boolean(party.tax_code && party.tax_code.trim().length > 0);
      }
      return { ok: true, values, recordEntityId: null, confidential: false };
    }

    case 'crm.quote.accepted': {
      const quoteId = ref.ids.quoteId ?? ref.recordId;
      if (!quoteId) return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      const quote = await trx
        .selectFrom('ludy_crm.quote')
        .select(['id', 'total', 'currency', 'deal_id', 'party_id', 'issuer_entity_id'])
        .where('org_id', '=', orgId)
        .where('id', '=', quoteId)
        .executeTakeFirst();
      if (!quote) return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      if (!entityAllowed(quote.issuer_entity_id, flowLegalEntityId, actorCtx)) {
        return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      }
      const party = quote.party_id
        ? await trx
            .selectFrom('ludy_kernel.party')
            .select(['id', 'kind'])
            .where('org_id', '=', orgId)
            .where('id', '=', quote.party_id)
            .executeTakeFirst()
        : undefined;
      values['quote.id'] = quote.id;
      values['quote.total'] = quote.total;
      values['quote.currency'] = quote.currency;
      values['deal.id'] = quote.deal_id;
      if (ref.ids.salesOrderId) values['salesOrder.id'] = ref.ids.salesOrderId;
      if (party) {
        values['party.id'] = party.id;
        values['party.kind'] = party.kind;
      }
      return { ok: true, values, recordEntityId: quote.issuer_entity_id, confidential: false };
    }

    case 'crm.booking.scheduled':
    case 'crm.booking.cancelled': {
      const bookingId = ref.ids.bookingId ?? ref.recordId;
      if (!bookingId) return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      const booking = await trx
        .selectFrom('ludy_crm.booking')
        .select(['id', 'event_type_id', 'deal_id', 'party_id'])
        .where('org_id', '=', orgId)
        .where('id', '=', bookingId)
        .executeTakeFirst();
      if (!booking) return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      const eventType = await trx
        .selectFrom('ludy_crm.event_type')
        .select(['host_user_id'])
        .where('org_id', '=', orgId)
        .where('id', '=', booking.event_type_id)
        .executeTakeFirst();
      const party = booking.party_id
        ? await trx
            .selectFrom('ludy_kernel.party')
            .select(['id', 'kind'])
            .where('org_id', '=', orgId)
            .where('id', '=', booking.party_id)
            .executeTakeFirst()
        : undefined;
      values['booking.id'] = booking.id;
      values['booking.eventTypeId'] = booking.event_type_id;
      if (eventType) values['booking.hostUserId'] = eventType.host_user_id;
      values['booking.hasDeal'] = booking.deal_id !== null;
      if (party) {
        values['party.id'] = party.id;
        values['party.kind'] = party.kind;
      }
      return { ok: true, values, recordEntityId: null, confidential: false };
    }

    case 'sign.envelope.completed':
    case 'sign.envelope.expiring_soon': {
      // eSign envelopes are org-scoped (no legal_entity_id column); fail closed for branch-scoped
      // actors or entity-scoped flows on expiring_soon (matching sign.installment.due & sign_ops_pulse).
      if (triggerEvent === 'sign.envelope.expiring_soon' && (!actorCtx.wholeOrg || flowLegalEntityId !== null)) {
        return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      }
      const envelopeId = ref.ids.envelopeId ?? ref.recordId;
      if (!envelopeId) return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      const env = await trx
        .selectFrom('ludy_sign.envelope')
        .select([
          'id',
          'status',
          'source_kind',
          'source_id',
          'created_by',
          'retained_org_visible',
          'retained_reader_ids',
        ])
        .where('org_id', '=', orgId)
        .where('id', '=', envelopeId)
        .executeTakeFirst();
      if (!env) return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      const isHrContract = env.source_kind === 'hr_contract';
      const isPrivateRetained =
        env.source_kind === 'meeting_minutes' || env.retained_org_visible === false;
      const isConfidential = isHrContract || isPrivateRetained;
      if (triggerEvent === 'sign.envelope.expiring_soon' && isConfidential) {
        return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      }
      if (isHrContract) {
        const canReadHr =
          actorCtx.role === 'owner' ||
          actorCtx.role === 'admin' ||
          env.created_by === actorCtx.userId;
        if (!canReadHr) {
          return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
        }
      }
      if (isPrivateRetained) {
        const readerIds = env.retained_reader_ids ?? [];
        const canReadRetained =
          env.created_by === actorCtx.userId || readerIds.includes(actorCtx.userId);
        if (!canReadRetained) {
          return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
        }
      }
      const depositRow = await trx
        .selectFrom('ludy_sign.envelope_deposit')
        .select('id')
        .where('org_id', '=', orgId)
        .where('envelope_id', '=', env.id)
        .executeTakeFirst();
      values['envelope.id'] = env.id;
      values['envelope.sourceKind'] = env.source_kind;
      values['envelope.confidential'] = isConfidential;
      values['envelope.hasDeposit'] = Boolean(depositRow);
      if (env.source_id && env.source_kind === 'crm_quote') {
        const q = await trx
          .selectFrom('ludy_crm.quote')
          .select('deal_id')
          .where('org_id', '=', orgId)
          .where('id', '=', env.source_id)
          .executeTakeFirst();
        if (q?.deal_id) values['deal.id'] = q.deal_id;
      } else if (env.source_id && env.source_kind === 'crm_order') {
        const so = await trx
          .selectFrom('ludy_crm.sales_order')
          .select('deal_id')
          .where('org_id', '=', orgId)
          .where('id', '=', env.source_id)
          .executeTakeFirst();
        if (so?.deal_id) values['deal.id'] = so.deal_id;
      }
      values['envelope.hasDeal'] = typeof values['deal.id'] === 'string' && values['deal.id'].length > 0;
      if (ref.scalars.daysUntilExpiry !== null && ref.scalars.daysUntilExpiry !== undefined) {
        values['envelope.daysUntilExpiry'] = ref.scalars.daysUntilExpiry;
      }
      return {
        ok: true,
        values,
        recordEntityId: null,
        confidential: isConfidential,
        ...(isConfidential
          ? {
              restrictedSource: {
                kind: 'envelope' as const,
                envelopeId: env.id,
                sourceKind: env.source_kind,
                sourceId: env.source_id,
                status: env.status,
                isHrContract,
                isPrivateRetained,
                createdBy: env.created_by,
                retainedReaderIds: env.retained_reader_ids ?? [],
              },
            }
          : {}),
      };
    }

    case 'sign.envelope.attention_needed': {
      // eSign envelopes are org-scoped (no legal_entity_id column); fail closed for branch-scoped
      // actors or entity-scoped flows (matching sign.envelope.expiring_soon and sign_ops_pulse).
      if (!actorCtx.wholeOrg || flowLegalEntityId !== null) {
        return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      }
      const envelopeId = ref.ids.envelopeId ?? ref.recordId;
      const reason = normalizeSignAttentionReason(ref.scalars.reason);
      if (!envelopeId || !reason) {
        return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      }
      const { rows: appRows } = await sql<{ enabled: boolean }>`
        SELECT ludy_kernel.org_app_on(${orgId}::uuid, 'sign') AS enabled`.execute(trx);
      if (!appRows[0]?.enabled) {
        return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      }
      // Strictly omit title and all counterparty prose; derive all metadata from the DB.
      const { rows: envRows } = await sql<{
        id: string;
        status: string;
        source_kind: string;
        declined_at: Date | null;
        decline_acknowledged_at: Date | null;
        updated_at: Date;
        retained_org_visible: boolean | null;
        decline_bucket: string;
      }>`
        SELECT
          e.id,
          e.status,
          e.source_kind,
          e.declined_at,
          e.decline_acknowledged_at,
          e.updated_at,
          e.retained_org_visible,
          pg_catalog.to_char(COALESCE(e.declined_at, e.updated_at) AT TIME ZONE 'UTC', 'YYYYMMDD') AS decline_bucket
        FROM ludy_sign.envelope e
        WHERE e.org_id = ${orgId}::uuid
          AND e.id = ${envelopeId}::uuid`.execute(trx);
      const env = envRows[0];
      if (!env) return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      const isConfidential =
        env.source_kind === 'hr_contract' ||
        env.source_kind === 'meeting_minutes' ||
        env.retained_org_visible === false;
      if (isConfidential) {
        return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      }
      let openChangeRequestCount = 0;
      let eventTs: Date | string;
      let bucket: string;
      if (reason === 'declined') {
        if (env.status !== 'declined' || env.decline_acknowledged_at !== null) {
          return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
        }
        eventTs = env.declined_at ?? env.updated_at;
        bucket = env.decline_bucket;
      } else if (reason === 'stuck_viewed') {
        if (env.status !== 'sent' && env.status !== 'in_progress') {
          return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
        }
        const stuckCutoff = new Date(now.getTime() - SIGN_STUCK_VIEWED_MS);
        const { rows: svRows } = await sql<{
          oldest_viewed_at: Date | null;
          bucket: string | null;
        }>`
          SELECT
            pg_catalog.min(st.viewed_at) AS oldest_viewed_at,
            pg_catalog.to_char(pg_catalog.min(st.viewed_at) AT TIME ZONE 'UTC', 'YYYYMMDD') AS bucket
          FROM ludy_sign.signer st
          WHERE st.org_id = ${orgId}::uuid
            AND st.envelope_id = ${env.id}::uuid
            AND st.signer_role != 'cc'
            AND st.status = 'viewed'
            AND st.viewed_at IS NOT NULL
            AND st.viewed_at <= ${stuckCutoff}::timestamptz`.execute(trx);
        const oldestViewedAt = svRows[0]?.oldest_viewed_at ?? null;
        const svBucket = svRows[0]?.bucket ?? null;
        if (oldestViewedAt === null || !svBucket) {
          return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
        }
        eventTs = oldestViewedAt;
        bucket = svBucket;
      } else {
        if (env.status !== 'sent' && env.status !== 'in_progress') {
          return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
        }
        // Compute bucket from MAX(created_at) across ALL change requests (any status) at millisecond
        // precision so resolving the newest request never moves the key backwards, same-day follow-up
        // requests fire once, and unrelated envelope.version bumps never re-fire.
        const { rows: crRows } = await sql<{
          cnt: number;
          latest_created_at: Date | null;
          bucket: string | null;
        }>`
          SELECT
            pg_catalog.count(*) FILTER (WHERE ecr.status = 'open')::int AS cnt,
            pg_catalog.max(ecr.created_at) AS latest_created_at,
            pg_catalog.to_char(pg_catalog.max(ecr.created_at) AT TIME ZONE 'UTC', 'YYYYMMDDHH24MISSMS') AS bucket
          FROM ludy_sign.envelope_change_request ecr
          WHERE ecr.org_id = ${orgId}::uuid
            AND ecr.envelope_id = ${env.id}::uuid`.execute(trx);
        const cnt = Number(crRows[0]?.cnt ?? 0);
        const latestCreatedAt = crRows[0]?.latest_created_at ?? null;
        const crBucket = crRows[0]?.bucket ?? null;
        if (cnt <= 0 || latestCreatedAt === null || !crBucket) {
          return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
        }
        openChangeRequestCount = cnt;
        eventTs = latestCreatedAt;
        bucket = crBucket;
      }
      const daysSinceEvent = Math.max(
        0,
        Math.floor((now.getTime() - new Date(eventTs).getTime()) / 86_400_000),
      );
      values['envelope.id'] = env.id;
      values['envelope.reason'] = reason;
      values['envelope.sourceKind'] = env.source_kind;
      values['envelope.confidential'] = false;
      values['envelope.openChangeRequestCount'] = openChangeRequestCount;
      values['envelope.daysSinceEvent'] = daysSinceEvent;
      values['envelope.bucket'] = bucket;
      return {
        ok: true,
        values,
        recordEntityId: null,
        confidential: false,
      };
    }

    case 'sign.seal_cert.expiring_soon': {
      if (
        !actorCtx.wholeOrg ||
        flowLegalEntityId !== null ||
        (actorCtx.role !== 'owner' && actorCtx.role !== 'admin')
      ) {
        return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      }
      const { rows: appRows } = await sql<{ enabled: boolean }>`
        SELECT ludy_kernel.org_app_on(${orgId}::uuid, 'sign') AS enabled`.execute(trx);
      if (appRows[0]?.enabled !== true) {
        return { ok: false, reasonCode: 'MODULE_DISABLED' };
      }
      const candidate = flowRunContext?.sealCertExpiringCandidate;
      if (candidate === 'module_disabled') {
        return { ok: false, reasonCode: 'MODULE_DISABLED' };
      }
      if (!candidate || !candidate.hasData) {
        return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      }
      // Strictly non-secret status, days remaining, and bucket counts (zero serials, subjects,
      // issuers, labels, CSC URLs, credential IDs, hints, or ciphertext).
      values['sealCert.asOfDate'] = candidate.asOfDate;
      values['sealCert.period'] = candidate.period;
      values['sealCert.mode'] = candidate.mode;
      values['sealCert.expiryStatus'] = candidate.expiryStatus;
      values['sealCert.daysUntilExpiry'] = candidate.daysUntilExpiry;
      values['sealCert.bucket'] = candidate.bucket;
      values['sealCert.bucketLabel'] = flowSealCertExpiryBucketLabel(candidate.bucket, 'vi');
      values['sealCert.expiredCount'] = candidate.expiredCount;
      values['sealCert.expiringSoonCount'] = candidate.expiringSoonCount;
      values['sealCert.sevenDayCount'] = candidate.sevenDayCount;
      values['sealCert.fourteenDayCount'] = candidate.fourteenDayCount;
      values['sealCert.thirtyDayCount'] = candidate.thirtyDayCount;
      values['sealCert.needsReview'] = candidate.needsReview;
      values['sealCert.hasData'] = candidate.hasData;
      // Intentional runtime confidential: false so metered AI and R1 task interpolation run on strictly non-secret fields;
      // offboarding export omission remains enforced via offboarding.ts and FLOW_TRIGGER_SPECS.
      return { ok: true, values, recordEntityId: null, confidential: false };
    }

    case 'sign.scheduled_send.missed': {
      if (
        !actorCtx.wholeOrg ||
        flowLegalEntityId !== null ||
        (actorCtx.role !== 'owner' && actorCtx.role !== 'admin')
      ) {
        return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      }
      const { rows: appRows } = await sql<{ enabled: boolean }>`
        SELECT ludy_kernel.org_app_on(${orgId}::uuid, 'sign') AS enabled`.execute(trx);
      if (appRows[0]?.enabled !== true) {
        return { ok: false, reasonCode: 'MODULE_DISABLED' };
      }
      const candidate = flowRunContext?.scheduledSendMissedCandidate;
      if (candidate === 'module_disabled') {
        return { ok: false, reasonCode: 'MODULE_DISABLED' };
      }
      if (!candidate || !candidate.hasData) {
        return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      }
      // Strictly aggregate counts and age buckets only (zero envelope titles, signer emails,
      // envelope/user IDs, raw error free text, or runKey).
      values['scheduledSend.asOfDate'] = candidate.asOfDate;
      values['scheduledSend.period'] = candidate.period;
      values['scheduledSend.bucket'] = candidate.bucket;
      values['scheduledSend.bucketLabel'] = flowScheduledSendMissedBucketLabel(candidate.bucket, 'vi');
      values['scheduledSend.totalAffectedCount'] = candidate.totalAffectedCount;
      values['scheduledSend.missedCount'] = candidate.missedCount;
      values['scheduledSend.stuckOverdueCount'] = candidate.stuckOverdueCount;
      values['scheduledSend.missedFailedCount'] = candidate.missedFailedCount;
      values['scheduledSend.failedOtherCount'] = candidate.failedOtherCount;
      values['scheduledSend.oldestAgeHours'] = candidate.oldestAgeHours;
      values['scheduledSend.lt24hCount'] = candidate.lt24hCount;
      values['scheduledSend.h24_72Count'] = candidate.h24_72Count;
      values['scheduledSend.d3_7Count'] = candidate.d3_7Count;
      values['scheduledSend.d7PlusCount'] = candidate.d7PlusCount;
      values['scheduledSend.truncated'] = candidate.truncated;
      values['scheduledSend.needsReview'] = candidate.needsReview;
      values['scheduledSend.hasData'] = candidate.hasData;
      // Intentional runtime confidential: false so metered AI and R1 task interpolation run on strictly aggregate non-PII counts;
      // offboarding export omission remains enforced via offboarding.ts and FLOW_TRIGGER_SPECS.
      return { ok: true, values, recordEntityId: null, confidential: false };
    }

    case 'sign.obligation.renewal_due': {
      const obligationId = ref.ids.obligationId ?? ref.recordId;
      if (!obligationId) return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      const row = await trx
        .selectFrom('ludy_sign.envelope_obligation as o')
        .innerJoin('ludy_sign.envelope as e', (join) =>
          join.onRef('e.org_id', '=', 'o.org_id').onRef('e.id', '=', 'o.envelope_id'),
        )
        .select([
          'o.id',
          'o.envelope_id',
          'o.expiry_date',
          'o.renewal_notice_days',
          'o.auto_renew',
          'o.status',
          'o.superseded_by_envelope_id',
          'e.status as envelope_status',
          'e.source_kind',
          'e.retained_org_visible',
        ])
        .where('o.org_id', '=', orgId)
        .where('o.id', '=', obligationId)
        .executeTakeFirst();
      if (!row) return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      if (
        row.status !== 'confirmed' ||
        row.superseded_by_envelope_id !== null ||
        row.envelope_status !== 'completed' ||
        !row.expiry_date
      ) {
        return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      }
      // Strictly exclude confidential HR contracts, meeting minutes, private retained envelopes,
      // and source kinds unsupported by sign.flow.propose_draft (e.g. external_archived).
      if (
        row.source_kind === 'hr_contract' ||
        row.source_kind === 'meeting_minutes' ||
        row.retained_org_visible === false ||
        !(SIGN_FLOW_ALLOWED_SOURCE_KINDS as readonly string[]).includes(row.source_kind)
      ) {
        return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      }
      const expiryDateIso = row.expiry_date.slice(0, 10);
      const todayVn = vietnamDateIso(now);
      const rawDaysUntilRenewal = daysBetweenIsoDates(todayVn, expiryDateIso);
      if (rawDaysUntilRenewal < 0) {
        return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      }
      const daysUntilRenewal = rawDaysUntilRenewal;
      const bucket = daysUntilRenewal <= 7 ? 'd7' : daysUntilRenewal <= 14 ? 'd14' : 'd30';
      values['obligation.id'] = row.id;
      values['obligation.expiryDate'] = expiryDateIso;
      values['obligation.daysUntilRenewal'] = daysUntilRenewal;
      values['obligation.bucket'] = bucket;
      values['obligation.autoRenew'] = row.auto_renew === true;
      if (typeof row.renewal_notice_days === 'number' && Number.isFinite(row.renewal_notice_days)) {
        values['obligation.renewalNoticeDays'] = row.renewal_notice_days;
      }
      const docRows = await trx
        .selectFrom('ludy_sign.envelope_document')
        .select('id')
        .where('org_id', '=', orgId)
        .where('envelope_id', '=', row.envelope_id)
        .limit(2)
        .execute();
      values['envelope.id'] = row.envelope_id;
      values['envelope.sourceKind'] = row.source_kind;
      values['envelope.confidential'] = false;
      values['envelope.isMultiDocument'] = docRows.length > 1;
      return {
        ok: true,
        values,
        recordEntityId: null,
        confidential: false,
      };
    }

    case 'sign.installment.due': {
      // eSign envelopes are org-scoped (no legal_entity_id column); fail closed for branch-scoped
      // actors or entity-scoped flows (matching sign_ops_pulse).
      if (!actorCtx.wholeOrg || flowLegalEntityId !== null) {
        return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      }
      const installmentId = ref.ids.installmentId ?? ref.recordId;
      if (!installmentId) return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      const row = await trx
        .selectFrom('ludy_sign.envelope_installment as ei')
        .innerJoin('ludy_sign.envelope as e', (join) =>
          join.onRef('e.org_id', '=', 'ei.org_id').onRef('e.id', '=', 'ei.envelope_id'),
        )
        .select([
          'ei.id',
          'ei.envelope_id',
          'ei.seq',
          'ei.amount',
          'ei.currency',
          'ei.due_date',
          'ei.status',
          'e.status as envelope_status',
          'e.source_kind',
          'e.retained_org_visible',
        ])
        .where('ei.org_id', '=', orgId)
        .where('ei.id', '=', installmentId)
        .executeTakeFirst();
      if (!row) return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      if (
        row.status !== 'pending' ||
        !row.due_date ||
        (row.envelope_status !== 'sent' &&
          row.envelope_status !== 'in_progress' &&
          row.envelope_status !== 'completed')
      ) {
        return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      }
      // Strictly exclude confidential HR contracts, meeting minutes, private retained envelopes,
      // and source kinds unsupported by sign.flow.propose_draft.
      if (
        row.source_kind === 'hr_contract' ||
        row.source_kind === 'meeting_minutes' ||
        row.retained_org_visible === false ||
        !(SIGN_FLOW_ALLOWED_SOURCE_KINDS as readonly string[]).includes(row.source_kind)
      ) {
        return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      }
      const dueDateIso = normalizeSqlDateIso(row.due_date);
      const todayVn = vietnamDateIso(now);
      const daysUntilDue = daysBetweenIsoDates(todayVn, dueDateIso);
      if (daysUntilDue > 30) {
        return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      }
      const overdueDays = Math.max(0, -daysUntilDue);
      const bucket = signInstallmentBucketOf(daysUntilDue);
      values['installment.id'] = row.id;
      values['installment.seq'] = row.seq;
      values['installment.amount'] = formatSignInstallmentAmount(row.amount);
      values['installment.currency'] = row.currency || 'VND';
      values['installment.dueDate'] = dueDateIso;
      values['installment.daysUntilDue'] = daysUntilDue;
      values['installment.overdueDays'] = overdueDays;
      values['installment.bucket'] = bucket;
      values['envelope.id'] = row.envelope_id;
      values['envelope.sourceKind'] = row.source_kind;
      values['envelope.status'] = row.envelope_status;
      values['envelope.confidential'] = false;
      return {
        ok: true,
        values,
        recordEntityId: null,
        confidential: false,
      };
    }

    case 'finance.payment_collection.received': {
      const eventId = ref.ids.eventId;
      const webhookEvent = eventId
        ? await trx
            .selectFrom('ludy_finance.payment_collection_webhook_event')
            .select([
              'id',
              'amount',
              'currency',
              'provider',
              'intent_id',
              'legal_entity_id',
              'proposal_id',
              'paid_at',
            ])
            .where('org_id', '=', orgId)
            .where('id', '=', eventId)
            .executeTakeFirst()
        : undefined;
      const intentId = ref.ids.intentId ?? webhookEvent?.intent_id ?? (!eventId ? ref.recordId : null);
      const intent = intentId
        ? await trx
            .selectFrom('ludy_finance.payment_collection_intent')
            .select(['id', 'amount', 'currency', 'provider', 'legal_entity_id', 'paid_at'])
            .where('org_id', '=', orgId)
            .where('id', '=', intentId)
            .executeTakeFirst()
        : undefined;
      if (!webhookEvent && !intent) return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      const entityId = webhookEvent?.legal_entity_id ?? intent?.legal_entity_id ?? null;
      if (!entityAllowed(entityId, flowLegalEntityId, actorCtx)) {
        return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      }
      if (webhookEvent?.id) {
        values['collection.eventId'] = webhookEvent.id;
      }
      if (intent?.id ?? webhookEvent?.intent_id) {
        values['collection.intentId'] = intent?.id ?? webhookEvent!.intent_id!;
      }
      const paidAtRaw = webhookEvent?.paid_at ?? intent?.paid_at ?? null;
      if (paidAtRaw !== null) {
        const paidAtDate = paidAtRaw instanceof Date ? paidAtRaw : new Date(paidAtRaw);
        if (!Number.isNaN(paidAtDate.getTime())) {
          values['collection.paidDate'] = vietnamDateIso(paidAtDate);
        }
      }
      values['collection.amount'] = webhookEvent?.amount ?? intent!.amount;
      values['collection.currency'] = webhookEvent?.currency ?? intent!.currency;
      values['collection.provider'] = webhookEvent?.provider ?? intent!.provider;
      values['collection.legalEntityId'] = entityId;
      values['collection.hasExistingProposal'] =
        (webhookEvent?.proposal_id !== null && webhookEvent?.proposal_id !== undefined) ||
        (ref.ids.proposalId !== null && ref.ids.proposalId !== undefined);
      return { ok: true, values, recordEntityId: entityId, confidential: false };
    }

    case 'finance.voucher.recorded': {
      const voucherId = ref.ids.voucherId ?? ref.recordId;
      if (!voucherId) return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      const voucher = await trx
        .selectFrom('ludy_finance.cash_voucher')
        .select(['id', 'voucher_type', 'amount', 'legal_entity_id'])
        .where('org_id', '=', orgId)
        .where('id', '=', voucherId)
        .executeTakeFirst();
      if (!voucher) return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      if (!entityAllowed(voucher.legal_entity_id, flowLegalEntityId, actorCtx)) {
        return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      }
      values['voucher.id'] = voucher.id;
      values['voucher.type'] = voucher.voucher_type;
      values['voucher.amount'] = voucher.amount;
      values['voucher.legalEntityId'] = voucher.legal_entity_id;
      return { ok: true, values, recordEntityId: voucher.legal_entity_id, confidential: false };
    }

    case 'finance.bank.imported': {
      const importId = ref.ids.importId ?? ref.recordId;
      if (!importId) return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      const row = await trx
        .selectFrom('ludy_finance.bank_line')
        .select([
          sql<number>`count(*)::int`.as('total_lines'),
          sql<number>`count(*) FILTER (WHERE ambiguous)::int`.as('ambiguous_lines'),
          sql<string | null>`min(legal_entity_id::text)`.as('legal_entity_id'),
          sql<number>`count(DISTINCT legal_entity_id)::int`.as('entity_count'),
        ])
        .where('org_id', '=', orgId)
        .where('import_id', '=', importId)
        .executeTakeFirst();
      if (!row || Number(row.total_lines) === 0 || !row.legal_entity_id || Number(row.entity_count) !== 1) {
        return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      }
      if (!entityAllowed(row.legal_entity_id, flowLegalEntityId, actorCtx)) {
        return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      }
      const totalLines = Number(row.total_lines);
      const dbAmbiguous = Number(row.ambiguous_lines);
      const rawConflicts =
        typeof ref.scalars.conflicts === 'number' &&
        Number.isFinite(ref.scalars.conflicts) &&
        ref.scalars.conflicts >= 0
          ? Math.trunc(ref.scalars.conflicts)
          : 0;
      // Keep counts strictly DB-authoritative: bank_line persists both ambiguous and conflict rows with ambiguous = true.
      const ambiguousCount = dbAmbiguous;
      const conflictCount = Math.min(rawConflicts, dbAmbiguous);
      // Strictly aggregate counts and flags only (zero bank_account, counterparty_account, description, or bank_ref).
      values['bankImport.importId'] = importId;
      values['bankImport.legalEntityId'] = row.legal_entity_id;
      values['bankImport.totalLines'] = totalLines;
      values['bankImport.ambiguousCount'] = ambiguousCount;
      values['bankImport.conflictCount'] = conflictCount;
      values['bankImport.hasConflicts'] = conflictCount > 0;
      values['bankImport.needsReview'] = ambiguousCount > 0 || conflictCount > 0;
      return { ok: true, values, recordEntityId: row.legal_entity_id, confidential: false };
    }

    case 'finance.portal_list.recorded': {
      const listId = ref.ids.listId ?? ref.recordId;
      if (!listId) return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      const list = await trx
        .selectFrom('ludy_finance.portal_invoice_list')
        .select([
          'id',
          'legal_entity_id',
          'period',
          'direction',
          'status',
          'row_count',
          'skipped_count',
          'own_sales_count',
          'other_buyer_count',
          'removed_at',
        ])
        .where('org_id', '=', orgId)
        .where('id', '=', listId)
        .executeTakeFirst();
      if (!list || list.removed_at !== null || list.status === 'pending') {
        return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      }
      if (!entityAllowed(list.legal_entity_id, flowLegalEntityId, actorCtx)) {
        return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      }
      const direction = list.direction === 'sale' ? 'sale' : 'purchase';
      const status = list.status === 'failed' ? 'failed' : 'done';
      const rowCount = Math.max(0, Number(list.row_count ?? 0));
      const skippedCount = Math.max(0, Number(list.skipped_count ?? 0));
      const ownSalesCount = Math.max(0, Number(list.own_sales_count ?? 0));
      const otherBuyerCount = Math.max(0, Number(list.other_buyer_count ?? 0));
      const hasFailed = status === 'failed';
      const hasSkipped = skippedCount > 0;
      const hasOwnSales = ownSalesCount > 0;
      const hasOtherBuyer = otherBuyerCount > 0;
      // Strictly aggregate counts and flags only (zero buyer_tax_code, filename, file_id, error, or credentials).
      values['portalList.listId'] = list.id;
      values['portalList.legalEntityId'] = list.legal_entity_id;
      values['portalList.period'] = list.period;
      values['portalList.direction'] = direction;
      values['portalList.status'] = status;
      values['portalList.rowCount'] = rowCount;
      values['portalList.skippedCount'] = skippedCount;
      values['portalList.ownSalesCount'] = ownSalesCount;
      values['portalList.otherBuyerCount'] = otherBuyerCount;
      values['portalList.hasFailed'] = hasFailed;
      values['portalList.hasSkipped'] = hasSkipped;
      values['portalList.hasOwnSales'] = hasOwnSales;
      values['portalList.hasOtherBuyer'] = hasOtherBuyer;
      values['portalList.needsReview'] = hasFailed || hasSkipped || hasOwnSales || hasOtherBuyer;
      return { ok: true, values, recordEntityId: list.legal_entity_id, confidential: false };
    }

    case 'kernel.proposal.original_flagged': {
      const proposalId = ref.ids.proposalId ?? ref.recordId;
      const fileId = ref.ids.fileId;
      if (!proposalId || !fileId) return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      const proposal = await trx
        .selectFrom('ludy_kernel.proposal')
        .select(['id', 'status', 'legal_entity_id'])
        .where('org_id', '=', orgId)
        .where('id', '=', proposalId)
        .executeTakeFirst();
      if (!proposal || proposal.status !== 'executed') {
        return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      }
      // Scope strictly to proposal.legal_entity_id (matching packages/kernel/src/notifications.ts:449).
      if (!entityAllowed(proposal.legal_entity_id, flowLegalEntityId, actorCtx)) {
        return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      }
      // Read closed status flags only (never raw XML result JSON, filename, checks, or amounts).
      const extraction = await trx
        .selectFrom('ludy_kernel.extraction')
        .select([
          'id',
          'original_differs',
          sql<string | null>`result -> 'signature' ->> 'status'`.as('signature_status'),
        ])
        .where('org_id', '=', orgId)
        .where('file_id', '=', fileId)
        .where('original_of_proposal_id', '=', proposalId)
        .where('status', '=', 'done')
        .orderBy('created_at', 'desc')
        .orderBy('id', 'desc')
        .limit(1)
        .executeTakeFirst();
      if (!extraction) {
        return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      }
      const differs = extraction.original_differs === true;
      const sigStatus = extraction.signature_status;
      // Refuse unflagged attachments (defense-in-depth against forged events).
      if (!differs && sigStatus === 'verified') {
        return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      }
      const signature =
        sigStatus === 'verified'
          ? 'verified'
          : sigStatus === 'unverified'
            ? 'unverified'
            : 'none';
      values['original.proposalId'] = proposal.id;
      values['original.fileId'] = fileId;
      values['original.legalEntityId'] = proposal.legal_entity_id;
      values['original.differs'] = differs;
      values['original.signature'] = signature;
      values['original.needsReview'] = true;
      return { ok: true, values, recordEntityId: proposal.legal_entity_id, confidential: false };
    }

    case 'finance.invoice.overdue': {
      const invoiceId = ref.ids.invoiceId ?? ref.recordId;
      if (!invoiceId) return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      const invoiceSource =
        ref.scalars.invoiceSource === 'opening_invoice' ? 'opening_invoice' : 'purchase_document';
      // Both purchase_document.total and OpenInvoice.amountDue are stored in the org's book currency
      // (matching orgBookCurrency / flowOverdueCandidates), never the original foreign invoice currency (#13631).
      const tenantRow = await trx
        .selectFrom('ludy_kernel.tenant')
        .select(['base_currency'])
        .where('org_id', '=', orgId)
        .executeTakeFirst();
      const bookCur = (tenantRow?.base_currency ?? 'VND').trim().toUpperCase();
      let record:
        | {
            readonly id: string;
            readonly partyId: string;
            readonly total: string;
            readonly currency: string;
            readonly legalEntityId: string;
            readonly invoiceDate: string;
            readonly dueDate: string | null;
          }
        | undefined;

      if (invoiceSource !== 'opening_invoice') {
        const doc = await trx
          .selectFrom('ludy_finance.purchase_document as d')
          .leftJoin('ludy_finance.purchase_document_void as v', (join) =>
            join.onRef('v.org_id', '=', 'd.org_id').onRef('v.document_id', '=', 'd.id'),
          )
          .select(['d.id', 'd.party_id', 'd.total', 'd.legal_entity_id', 'd.invoice_date', 'd.due_date'])
          .where('d.org_id', '=', orgId)
          .where('d.id', '=', invoiceId)
          .where('d.direction', '=', 'sale')
          .where('v.document_id', 'is', null)
          .executeTakeFirst();
        if (doc) {
          record = {
            id: doc.id,
            partyId: doc.party_id,
            total: doc.total,
            currency: bookCur,
            legalEntityId: doc.legal_entity_id,
            invoiceDate: doc.invoice_date,
            dueDate: doc.due_date,
          };
        }
      }

      if (!record) {
        // Support opening-balance receivable invoices (ludy_finance.opening_invoice) when an overdue
        // customer's oldest open document comes from the opening balance entry in force.
        const opening = await trx
          .selectFrom('ludy_finance.opening_invoice as o')
          .innerJoin('ludy_finance.journal_entry as e', (join) =>
            join.onRef('e.org_id', '=', 'o.org_id').onRef('e.id', '=', 'o.entry_id'),
          )
          .innerJoin('ludy_finance.journal_line as l', (join) =>
            join
              .onRef('l.org_id', '=', 'o.org_id')
              .onRef('l.entry_id', '=', 'o.entry_id')
              .onRef('l.line_no', '=', 'o.line_no'),
          )
          .innerJoin('ludy_kernel.party as x', (join) =>
            join.onRef('x.org_id', '=', 'l.org_id').onRef('x.id', '=', 'l.party_id'),
          )
          .select([
            'o.id',
            sql<string>`coalesce(x.duplicate_of, x.id)`.as('party_id'),
            'o.amount',
            'o.legal_entity_id',
            'o.issue_date',
            'o.due_date',
          ])
          .where('o.org_id', '=', orgId)
          .where('o.id', '=', invoiceId)
          .where('e.source_type', '=', 'finance.opening_balance')
          .where(
            sql<boolean>`not exists (select 1 from ludy_finance.journal_entry r where r.org_id = e.org_id and r.reverses_entry_id = e.id)`,
          )
          .executeTakeFirst();
        if (opening) {
          record = {
            id: opening.id,
            partyId: opening.party_id,
            total: opening.amount,
            currency: bookCur,
            legalEntityId: opening.legal_entity_id,
            invoiceDate: opening.issue_date,
            dueDate: opening.due_date,
          };
        }
      }

      if (!record) return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      if (!entityAllowed(record.legalEntityId, flowLegalEntityId, actorCtx)) {
        return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      }
      let overdueDays =
        ref.scalars.overdueDays !== null && ref.scalars.overdueDays !== undefined
          ? Number(ref.scalars.overdueDays)
          : null;
      if (overdueDays === null || !Number.isFinite(overdueDays)) {
        const todayVn = vietnamDateIso(new Date());
        if (record.dueDate) {
          overdueDays = Math.max(0, daysBetweenIsoDates(record.dueDate, todayVn));
        } else {
          const custTerms = await trx
            .selectFrom('ludy_finance.customer_collection')
            .select('terms_days')
            .where('org_id', '=', orgId)
            .where('party_id', '=', record.partyId)
            .executeTakeFirst();
          const termsDays = custTerms?.terms_days ?? 30;
          const ageDays = daysBetweenIsoDates(record.invoiceDate, todayVn);
          overdueDays = Math.max(0, ageDays - termsDays);
        }
      }
      const zaloContact = await trx
        .selectFrom('ludy_kernel.conversation_identity')
        .select('id')
        .where('org_id', '=', orgId)
        .where('party_id', '=', record.partyId)
        .where('provider', '=', 'zalo_oa')
        .where('erased_at', 'is', null)
        .executeTakeFirst();
      values['invoice.id'] = record.id;
      values['invoice.overdueDays'] = overdueDays;
      const hasValidLiveAmountDue =
        typeof ref.scalars.amountDue === 'string' &&
        /^\d{1,12}(\.\d{1,6})?$/.test(ref.scalars.amountDue) &&
        money(ref.scalars.amountDue).greaterThan(0) &&
        money(ref.scalars.amountDue).lessThanOrEqualTo(money(record.total));
      values['invoice.amountDue'] = hasValidLiveAmountDue ? (ref.scalars.amountDue as string) : record.total;
      values['invoice.currency'] = record.currency;
      values['invoice.legalEntityId'] = record.legalEntityId;
      values['party.id'] = record.partyId;
      values['party.hasZaloConsent'] = Boolean(zaloContact);
      return { ok: true, values, recordEntityId: record.legalEntityId, confidential: false };
    }

    case 'finance.expense_budget.threshold_crossed': {
      const legalEntityId = ref.ids.legalEntityId ?? ref.recordId;
      if (!legalEntityId) return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      const entity = await trx
        .selectFrom('ludy_kernel.legal_entity')
        .select(['id'])
        .where('org_id', '=', orgId)
        .where('id', '=', legalEntityId)
        .executeTakeFirst();
      if (!entity) return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      if (!entityAllowed(entity.id, flowLegalEntityId, actorCtx)) {
        return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      }
      const month = typeof ref.scalars.month === 'string' && FLOW_PERIOD_YM_RE.test(ref.scalars.month)
        ? ref.scalars.month
        : vietnamDateIso(new Date()).slice(0, 7);
      const category =
        typeof ref.scalars.category === 'string' && FLOW_EXPENSE_BUDGET_CATEGORIES.has(ref.scalars.category)
          ? ref.scalars.category
          : null;
      if (!category) return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      const status = ref.scalars.status === 'over' ? 'over' : 'warning';
      const warningPct =
        typeof ref.scalars.warningPct === 'number' &&
        Number.isInteger(ref.scalars.warningPct) &&
        ref.scalars.warningPct >= 50 &&
        ref.scalars.warningPct <= 99
          ? ref.scalars.warningPct
          : 80;
      const threshold =
        status === 'over'
          ? 100
          : typeof ref.scalars.threshold === 'number' && Number.isFinite(ref.scalars.threshold)
            ? ref.scalars.threshold
            : warningPct;
      const validDec = (v: unknown): string =>
        typeof v === 'string' && /^-?\d+(?:\.\d+)?$/.test(v) ? v : '0';
      const rawPct = ref.scalars.percentUsed;
      const pctNum =
        typeof rawPct === 'string' && /^-?\d+(?:\.\d+)?$/.test(rawPct)
          ? Number(rawPct)
          : null;
      const regime =
        typeof ref.scalars.regime === 'string' &&
        ['tt133', 'tt99', 'us_gaap', 'uk_gaap', 'ifrs_sme'].includes(ref.scalars.regime)
          ? ref.scalars.regime
          : 'tt133';
      const currency =
        typeof ref.scalars.currency === 'string' && /^[A-Z]{3}$/.test(ref.scalars.currency)
          ? ref.scalars.currency
          : 'VND';

      // Strictly aggregate-only, zero PII (never party names, MST, or template labels).
      values['budget.legalEntityId'] = entity.id;
      values['budget.month'] = month;
      values['budget.regime'] = regime;
      values['budget.currency'] = currency;
      values['budget.category'] = category;
      values['budget.status'] = status;
      values['budget.threshold'] = threshold;
      values['budget.warningPct'] = warningPct;
      values['budget.percentUsed'] = pctNum !== null && Number.isFinite(pctNum) ? pctNum : null;
      values['budget.budgetAmount'] = validDec(ref.scalars.budgetAmount);
      values['budget.actualAmount'] = validDec(ref.scalars.actualAmount);
      values['budget.remainingAmount'] = validDec(ref.scalars.remainingAmount);
      values['budget.totalBudget'] = validDec(ref.scalars.totalBudget);
      values['budget.totalActual'] = validDec(ref.scalars.totalActual);
      return { ok: true, values, recordEntityId: entity.id, confidential: false };
    }

    case 'finance.recurring_expense.due': {
      const templateId = ref.ids.templateId ?? ref.recordId;
      if (!templateId) return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      const tpl = await trx
        .selectFrom('ludy_finance.recurring_expense_template')
        .select([
          'id',
          'legal_entity_id',
          'label',
          'category',
          'voucher_type',
          'amount',
          'party_id',
          'expense_account',
          'cash_account',
          'day_of_month',
          'active',
        ])
        .where('org_id', '=', orgId)
        .where('id', '=', templateId)
        .executeTakeFirst();
      if (!tpl || !tpl.active) return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      if (!entityAllowed(tpl.legal_entity_id, flowLegalEntityId, actorCtx)) {
        return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      }
      const month = typeof ref.scalars.month === 'string' && FLOW_PERIOD_YM_RE.test(ref.scalars.month)
        ? ref.scalars.month
        : vietnamDateIso(new Date()).slice(0, 7);
      const voucherDate = flowClampDayToMonth(month, Number(tpl.day_of_month));
      const tenantRow = await trx
        .selectFrom('ludy_kernel.tenant')
        .select(['base_currency'])
        .where('org_id', '=', orgId)
        .executeTakeFirst();
      const currency = (tenantRow?.base_currency ?? 'VND').trim().toUpperCase();

      values['recurring.templateId'] = tpl.id;
      values['recurring.legalEntityId'] = tpl.legal_entity_id;
      values['recurring.month'] = month;
      values['recurring.category'] = tpl.category;
      values['recurring.voucherType'] = tpl.voucher_type;
      values['recurring.voucherDate'] = voucherDate;
      values['recurring.dayOfMonth'] = Number(tpl.day_of_month);
      values['recurring.amount'] = new Decimal(tpl.amount).toFixed();
      values['recurring.currency'] = currency;
      values['recurring.expenseAccount'] = tpl.expense_account;
      values['recurring.cashAccount'] = tpl.cash_account;
      values['recurring.hasParty'] = tpl.party_id !== null;
      values['recurring.partyId'] = tpl.party_id ?? '';
      values['recurring.description'] = flowRecurringMemo(tpl.label, month);
      return { ok: true, values, recordEntityId: tpl.legal_entity_id, confidential: false };
    }

    case 'finance.month_end.approaching': {
      const legalEntityId = ref.ids.legalEntityId ?? ref.recordId;
      if (!legalEntityId) return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      const { rows: appRows } = await sql<{ enabled: boolean }>`
        SELECT ludy_kernel.org_app_on(${orgId}::uuid, 'finance') AS enabled`.execute(trx);
      if (appRows[0]?.enabled !== true) {
        return { ok: false, reasonCode: 'MODULE_DISABLED' };
      }
      const entity = await trx
        .selectFrom('ludy_kernel.legal_entity')
        .select(['id'])
        .where('org_id', '=', orgId)
        .where('id', '=', legalEntityId)
        .executeTakeFirst();
      if (!entity) return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      if (!entityAllowed(entity.id, flowLegalEntityId, actorCtx)) {
        return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      }
      const todayIso = vietnamDateIso(now);
      const period =
        typeof ref.scalars.period === 'string' && FLOW_PERIOD_YM_RE.test(ref.scalars.period)
          ? ref.scalars.period
          : todayIso.slice(0, 7);
      const bounds = monthEndPeriodBounds(period, todayIso);
      if (!bounds) return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      const windowKey: MonthEndWindowKey =
        typeof ref.scalars.window === 'string' && FLOW_MONTH_END_WINDOW_SET.has(ref.scalars.window)
          ? (ref.scalars.window as MonthEndWindowKey)
          : bounds.window;
      const readiness = await loadFinanceMonthEndReadiness(
        trx,
        orgId,
        entity.id,
        bounds.period,
        bounds.monthFrom,
        bounds.monthNext,
        bounds.monthEndDate,
        todayIso,
      );
      if (readiness.periodLocked) {
        return { ok: false, reasonCode: 'PERIOD_LOCKED' };
      }
      const isFirstWindow = flowRunContext
        ? await isFirstMonthEndWindowForPeriod(
            trx,
            orgId,
            flowRunContext.flowId,
            entity.id,
            bounds.period,
            flowRunContext.currentIdempotencyKey,
          )
        : true;
      // Strictly aggregate readiness counts and flags only (zero raw account numbers, party names, tax codes, or secrets).
      values['monthEnd.legalEntityId'] = entity.id;
      values['monthEnd.period'] = bounds.period;
      values['monthEnd.window'] = windowKey;
      values['monthEnd.daysUntilEnd'] = bounds.daysUntilEnd;
      values['monthEnd.monthEndDate'] = bounds.monthEndDate;
      values['monthEnd.hasData'] = readiness.hasData;
      values['monthEnd.status'] = readiness.status;
      values['monthEnd.statusLabel'] = flowMonthEndStatusLabel(readiness.status, 'vi');
      values['monthEnd.windowLabel'] = formatMonthEndWindowLabel(bounds.daysUntilEnd, 'vi');
      values['monthEnd.pendingProposals'] = readiness.pendingProposals;
      values['monthEnd.unbookedBankLines'] = readiness.unbookedBankLines;
      values['monthEnd.portalListsCount'] = readiness.portalListsCount;
      values['monthEnd.stockCloseOpen'] = readiness.stockCloseOpen;
      values['monthEnd.stockCloseLabel'] = flowMonthEndStockCloseLabel(readiness.stockCloseOpen, 'vi');
      values['monthEnd.openItemsCount'] = readiness.openItemsCount;
      values['monthEnd.isFirstWindowForPeriod'] = isFirstWindow;
      return { ok: true, values, recordEntityId: entity.id, confidential: false };
    }

    case 'finance.tax_deadline.approaching': {
      const legalEntityId = ref.ids.legalEntityId ?? ref.recordId;
      if (!legalEntityId) return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      const { rows: appRows } = await sql<{ enabled: boolean }>`
        SELECT ludy_kernel.org_app_on(${orgId}::uuid, 'finance') AS enabled`.execute(trx);
      if (appRows[0]?.enabled !== true) {
        return { ok: false, reasonCode: 'MODULE_DISABLED' };
      }
      const entity = await trx
        .selectFrom('ludy_kernel.legal_entity')
        .select(['id'])
        .where('org_id', '=', orgId)
        .where('id', '=', legalEntityId)
        .executeTakeFirst();
      if (!entity) return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      if (!entityAllowed(entity.id, flowLegalEntityId, actorCtx)) {
        return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      }
      const candidate = flowRunContext?.taxDeadlineCandidate;
      if (candidate === 'module_disabled') {
        return { ok: false, reasonCode: 'MODULE_DISABLED' };
      }
      if (!candidate) {
        return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      }
      const bucket: TaxDeadlineBucketKey = candidate.bucket ?? 'd14';
      const daysLeft = candidate.daysLeft ?? 0;
      const obligation = candidate.obligation ?? '';
      // Strictly PII-free aggregate readiness facts only (zero amounts, tax codes, party names, receipt numbers, or credentials).
      values['taxDeadline.legalEntityId'] = candidate.legalEntityId;
      values['taxDeadline.obligation'] = obligation;
      values['taxDeadline.obligationLabel'] = obligation
        ? flowTaxDeadlineObligationLabel(obligation, 'vi')
        : 'Chưa có dữ liệu thuế';
      values['taxDeadline.period'] = candidate.period ?? '';
      values['taxDeadline.dueDate'] = candidate.dueDate ?? '';
      values['taxDeadline.daysLeft'] = daysLeft;
      values['taxDeadline.bucket'] = bucket;
      values['taxDeadline.bucketLabel'] = candidate.hasData
        ? formatTaxDeadlineBucketLabel(bucket, daysLeft, 'vi')
        : 'chưa có dữ liệu';
      values['taxDeadline.overdue'] = candidate.overdue;
      values['taxDeadline.readiness'] = candidate.readiness;
      values['taxDeadline.readinessLabel'] = flowTaxDeadlineReadinessLabel(candidate.readiness, 'vi');
      values['taxDeadline.blockerCount'] = candidate.blockerCount;
      values['taxDeadline.attentionCount'] = candidate.attentionCount;
      values['taxDeadline.hasData'] = candidate.hasData;
      values['taxDeadline.overdueCount'] = candidate.overdueCount;
      values['taxDeadline.dueSoon7dCount'] = candidate.dueSoon7dCount;
      values['taxDeadline.blockedCount'] = candidate.blockedCount;
      values['taxDeadline.fctOpenCount'] = candidate.fctOpenCount;
      return { ok: true, values, recordEntityId: entity.id, confidential: false };
    }

    case 'finance.payable.overdue': {
      const legalEntityId = ref.ids.legalEntityId ?? ref.recordId;
      if (!legalEntityId) return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      const { rows: appRows } = await sql<{ enabled: boolean }>`
        SELECT ludy_kernel.org_app_on(${orgId}::uuid, 'finance') AS enabled`.execute(trx);
      if (appRows[0]?.enabled !== true) {
        return { ok: false, reasonCode: 'MODULE_DISABLED' };
      }
      const entity = await trx
        .selectFrom('ludy_kernel.legal_entity')
        .select(['id'])
        .where('org_id', '=', orgId)
        .where('id', '=', legalEntityId)
        .executeTakeFirst();
      if (!entity) return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      if (!entityAllowed(entity.id, flowLegalEntityId, actorCtx)) {
        return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      }
      const candidate = flowRunContext?.payableOverdueCandidate;
      if (candidate === 'module_disabled') {
        return { ok: false, reasonCode: 'MODULE_DISABLED' };
      }
      if (!candidate || !candidate.hasData || !candidate.bucket) {
        return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      }
      // Strictly aggregate overdue TK 331 facts (zero supplier names, bank account numbers, or payment credentials).
      values['payableOverdue.legalEntityId'] = candidate.legalEntityId;
      values['payableOverdue.asOfDate'] = candidate.asOfDate;
      values['payableOverdue.bucket'] = candidate.bucket;
      values['payableOverdue.bucketLabel'] = formatPayableOverdueBucketLabel(candidate.bucket, 'vi');
      values['payableOverdue.currency'] = candidate.currency;
      values['payableOverdue.bucketAmountDue'] = candidate.bucketAmountDue;
      values['payableOverdue.bucketSupplierCount'] = candidate.bucketSupplierCount;
      values['payableOverdue.bucketDocumentCount'] = candidate.bucketDocumentCount;
      values['payableOverdue.maxDaysOverdue'] = candidate.maxDaysOverdue;
      values['payableOverdue.oldestDueDate'] = candidate.oldestDueDate ?? '';
      values['payableOverdue.totalOverdueAmount'] = candidate.totalOverdueAmount;
      values['payableOverdue.totalOverdueSupplierCount'] = candidate.totalOverdueSupplierCount;
      values['payableOverdue.totalOverdueDocumentCount'] = candidate.totalOverdueDocumentCount;
      values['payableOverdue.estimatedDueDates'] = candidate.estimatedDueDates;
      values['payableOverdue.truncated'] = candidate.truncated;
      values['payableOverdue.hasData'] = candidate.hasData;
      return { ok: true, values, recordEntityId: entity.id, confidential: false };
    }

    case 'finance.advance.overdue': {
      const legalEntityId = ref.ids.legalEntityId ?? ref.recordId;
      if (!legalEntityId) return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      const { rows: appRows } = await sql<{ enabled: boolean }>`
        SELECT ludy_kernel.org_app_on(${orgId}::uuid, 'finance') AS enabled`.execute(trx);
      if (appRows[0]?.enabled !== true) {
        return { ok: false, reasonCode: 'MODULE_DISABLED' };
      }
      const entity = await trx
        .selectFrom('ludy_kernel.legal_entity')
        .select(['id'])
        .where('org_id', '=', orgId)
        .where('id', '=', legalEntityId)
        .executeTakeFirst();
      if (!entity) return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      if (!entityAllowed(entity.id, flowLegalEntityId, actorCtx)) {
        return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      }
      const candidate = flowRunContext?.advanceOverdueCandidate;
      if (candidate === 'module_disabled') {
        return { ok: false, reasonCode: 'MODULE_DISABLED' };
      }
      if (!candidate || !candidate.hasData) {
        return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      }
      // Strictly aggregate overdue TK 141 / 1130 facts (zero employee names, party UUIDs, or individual advance dates).
      values['advanceOverdue.legalEntityId'] = candidate.legalEntityId;
      values['advanceOverdue.asOfDate'] = candidate.asOfDate;
      values['advanceOverdue.accountCode'] = candidate.accountCode;
      values['advanceOverdue.bucket'] = candidate.bucket;
      values['advanceOverdue.bucketLabel'] = formatAdvanceOverdueBucketLabel(candidate.bucket, 'vi');
      values['advanceOverdue.currency'] = candidate.currency;
      values['advanceOverdue.bucketBalance'] = candidate.bucketBalance;
      values['advanceOverdue.bucketPersonCount'] = candidate.bucketPersonCount;
      values['advanceOverdue.maxDaysOpen'] = candidate.maxDaysOpen;
      values['advanceOverdue.totalOverdueBalance'] = candidate.totalOverdueBalance;
      values['advanceOverdue.totalOverduePersonCount'] = candidate.totalOverduePersonCount;
      values['advanceOverdue.unnamedBalance'] = candidate.unnamedBalance;
      values['advanceOverdue.overSettledCount'] = candidate.overSettledCount;
      values['advanceOverdue.overSettledTotal'] = candidate.overSettledTotal;
      values['advanceOverdue.truncated'] = candidate.truncated;
      values['advanceOverdue.hasData'] = candidate.hasData;
      return { ok: true, values, recordEntityId: entity.id, confidential: false };
    }

    case 'finance.bank.balance_mismatch': {
      const legalEntityId = ref.ids.legalEntityId ?? ref.recordId;
      if (!legalEntityId) return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      const { rows: appRows } = await sql<{ enabled: boolean }>`
        SELECT ludy_kernel.org_app_on(${orgId}::uuid, 'finance') AS enabled`.execute(trx);
      if (appRows[0]?.enabled !== true) {
        return { ok: false, reasonCode: 'MODULE_DISABLED' };
      }
      const entity = await trx
        .selectFrom('ludy_kernel.legal_entity')
        .select(['id'])
        .where('org_id', '=', orgId)
        .where('id', '=', legalEntityId)
        .executeTakeFirst();
      if (!entity) return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      if (!entityAllowed(entity.id, flowLegalEntityId, actorCtx)) {
        return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      }
      const candidate = flowRunContext?.bankBalanceMismatchCandidate;
      if (candidate === 'module_disabled') {
        return { ok: false, reasonCode: 'MODULE_DISABLED' };
      }
      if (!candidate || !candidate.hasData) {
        return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      }
      values['bankMismatch.legalEntityId'] = candidate.legalEntityId;
      values['bankMismatch.asOfDate'] = candidate.asOfDate;
      values['bankMismatch.accountCode'] = candidate.accountCode;
      values['bankMismatch.statementDate'] = candidate.statementDate;
      values['bankMismatch.driftBucket'] = candidate.driftBucket;
      values['bankMismatch.driftBucketLabel'] = formatBankBalanceDriftBucketLabel(
        candidate.driftBucket,
        'vi',
        candidate.currency,
      );
      values['bankMismatch.currency'] = candidate.currency;
      values['bankMismatch.statementBalance'] = candidate.statementBalance;
      values['bankMismatch.ledgerBalance'] = candidate.ledgerBalance;
      values['bankMismatch.difference'] = candidate.difference;
      values['bankMismatch.absDifference'] = candidate.absDifference;
      values['bankMismatch.likelyCause'] = candidate.likelyCause;
      values['bankMismatch.likelyCauseLabel'] = formatBankBalanceLikelyCauseLabel(candidate.likelyCause, 'vi');
      values['bankMismatch.manualVoucherCount'] = candidate.manualVoucherCount;
      values['bankMismatch.duplicateLineCount'] = candidate.duplicateLineCount;
      values['bankMismatch.balanceBreakCount'] = candidate.balanceBreakCount;
      values['bankMismatch.hasData'] = candidate.hasData;
      return { ok: true, values, recordEntityId: entity.id, confidential: false };
    }

    case 'finance.stock.low': {
      const legalEntityId = ref.ids.legalEntityId;
      if (!legalEntityId) return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      const { rows: appRows } = await sql<{ enabled: boolean }>`
        SELECT ludy_kernel.org_app_on(${orgId}::uuid, 'finance') AS enabled`.execute(trx);
      if (appRows[0]?.enabled !== true) {
        return { ok: false, reasonCode: 'MODULE_DISABLED' };
      }
      const entity = await trx
        .selectFrom('ludy_kernel.legal_entity')
        .select(['id'])
        .where('org_id', '=', orgId)
        .where('id', '=', legalEntityId)
        .executeTakeFirst();
      if (!entity) return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      if (!entityAllowed(entity.id, flowLegalEntityId, actorCtx)) {
        return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      }
      const candidate = flowRunContext?.stockLowCandidate;
      if (candidate === 'module_disabled') {
        return { ok: false, reasonCode: 'MODULE_DISABLED' };
      }
      if (!candidate || !candidate.hasData) {
        return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      }
      values['stockLow.legalEntityId'] = candidate.legalEntityId;
      values['stockLow.asOfDate'] = candidate.asOfDate;
      values['stockLow.itemId'] = candidate.itemId;
      values['stockLow.itemCode'] = candidate.itemCode;
      values['stockLow.itemName'] = candidate.itemName;
      values['stockLow.unit'] = candidate.unit;
      values['stockLow.bucket'] = candidate.bucket;
      values['stockLow.bucketLabel'] = formatStockLowBucketLabel(candidate.bucket, 'vi');
      values['stockLow.leadDays'] = candidate.leadDays;
      values['stockLow.onHand'] = candidate.onHand;
      values['stockLow.dailyOut'] = candidate.dailyOut;
      values['stockLow.coverDays'] = candidate.coverDays;
      values['stockLow.suggestedQuantity'] = candidate.suggestedQuantity;
      values['stockLow.hasData'] = candidate.hasData;
      return { ok: true, values, recordEntityId: entity.id, confidential: false };
    }

    case 'finance.fx.revaluation_due': {
      const legalEntityId = ref.ids.legalEntityId ?? ref.recordId;
      if (!legalEntityId) return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      const { rows: appRows } = await sql<{ enabled: boolean }>`
        SELECT ludy_kernel.org_app_on(${orgId}::uuid, 'finance') AS enabled`.execute(trx);
      if (appRows[0]?.enabled !== true) {
        return { ok: false, reasonCode: 'MODULE_DISABLED' };
      }
      const entity = await trx
        .selectFrom('ludy_kernel.legal_entity')
        .select(['id'])
        .where('org_id', '=', orgId)
        .where('id', '=', legalEntityId)
        .executeTakeFirst();
      if (!entity) return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      if (!entityAllowed(entity.id, flowLegalEntityId, actorCtx)) {
        return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      }
      const candidate = flowRunContext?.fxRevaluationCandidate;
      if (candidate === 'module_disabled') {
        return { ok: false, reasonCode: 'MODULE_DISABLED' };
      }
      if (!candidate || !candidate.hasData) {
        return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      }
      // Strictly aggregate currency totals and counts (zero party names, party UUIDs, or individual invoice details).
      values['fxReval.legalEntityId'] = candidate.legalEntityId;
      values['fxReval.asOfDate'] = candidate.asOfDate;
      values['fxReval.reportingDate'] = candidate.reportingDate;
      values['fxReval.period'] = candidate.period;
      values['fxReval.regime'] = candidate.regime;
      values['fxReval.destination'] = candidate.destination;
      values['fxReval.destinationLabel'] = formatFxRevaluationDestinationLabel(candidate.destination, 'vi');
      values['fxReval.currency'] = candidate.currency;
      values['fxReval.bookCurrency'] = candidate.bookCurrency;
      values['fxReval.itemCount'] = candidate.itemCount;
      values['fxReval.arCount'] = candidate.arCount;
      values['fxReval.apCount'] = candidate.apCount;
      values['fxReval.arForeignTotal'] = candidate.arForeignTotal;
      values['fxReval.apForeignTotal'] = candidate.apForeignTotal;
      values['fxReval.arBookTotal'] = candidate.arBookTotal;
      values['fxReval.apBookTotal'] = candidate.apBookTotal;
      values['fxReval.exposureBookTotal'] = candidate.exposureBookTotal;
      values['fxReval.hasPendingProposal'] = candidate.hasPendingProposal;
      values['fxReval.truncated'] = candidate.truncated;
      values['fxReval.hasData'] = candidate.hasData;
      return { ok: true, values, recordEntityId: entity.id, confidential: false };
    }

    case 'finance.depreciation.due': {
      const legalEntityId = ref.ids.legalEntityId ?? ref.recordId;
      if (!legalEntityId) return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      const { rows: appRows } = await sql<{ enabled: boolean }>`
        SELECT ludy_kernel.org_app_on(${orgId}::uuid, 'finance') AS enabled`.execute(trx);
      if (appRows[0]?.enabled !== true) {
        return { ok: false, reasonCode: 'MODULE_DISABLED' };
      }
      const entity = await trx
        .selectFrom('ludy_kernel.legal_entity')
        .select(['id'])
        .where('org_id', '=', orgId)
        .where('id', '=', legalEntityId)
        .executeTakeFirst();
      if (!entity) return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      if (!entityAllowed(entity.id, flowLegalEntityId, actorCtx)) {
        return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      }
      const candidate = flowRunContext?.depreciationDueCandidate;
      if (candidate === 'module_disabled') {
        return { ok: false, reasonCode: 'MODULE_DISABLED' };
      }
      if (!candidate || !candidate.hasData) {
        return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      }
      // Strictly aggregate depreciation counts and totals (zero asset names, asset IDs, or supplier PII).
      values['depreciation.legalEntityId'] = candidate.legalEntityId;
      values['depreciation.month'] = candidate.month;
      values['depreciation.reportingDate'] = candidate.reportingDate;
      values['depreciation.regime'] = candidate.regime;
      values['depreciation.currency'] = candidate.currency;
      values['depreciation.periodLocked'] = candidate.periodLocked;
      values['depreciation.canPrepareProposal'] = candidate.canPrepareProposal;
      values['depreciation.dueCount'] = candidate.dueCount;
      values['depreciation.postedCount'] = candidate.postedCount;
      values['depreciation.fullyAmortizedCount'] = candidate.fullyAmortizedCount;
      values['depreciation.heldBackCount'] = candidate.heldBackCount;
      values['depreciation.fixedAssetDueCount'] = candidate.fixedAssetDueCount;
      values['depreciation.prepaidDueCount'] = candidate.prepaidDueCount;
      values['depreciation.anomalyCount'] = candidate.anomalyCount;
      values['depreciation.blockingAnomalyCount'] = candidate.blockingAnomalyCount;
      values['depreciation.warningAnomalyCount'] = candidate.warningAnomalyCount;
      values['depreciation.dueMonthlyCharge'] = candidate.dueMonthlyCharge;
      values['depreciation.fixedDueMonthlyCharge'] = candidate.fixedDueMonthlyCharge;
      values['depreciation.prepaidDueMonthlyCharge'] = candidate.prepaidDueMonthlyCharge;
      values['depreciation.postedThisMonthTotal'] = candidate.postedThisMonthTotal;
      values['depreciation.closingNbv'] = candidate.closingNbv;
      values['depreciation.hasAnomalies'] = candidate.hasAnomalies;
      values['depreciation.needsReview'] = candidate.needsReview;
      values['depreciation.truncated'] = candidate.truncated;
      values['depreciation.hasData'] = candidate.hasData;
      return { ok: true, values, recordEntityId: entity.id, confidential: false };
    }

    case 'finance.recurring_sales.due': {
      const legalEntityId = ref.ids.legalEntityId ?? ref.recordId;
      if (!legalEntityId) return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      const { rows: appRows } = await sql<{ enabled: boolean }>`
        SELECT ludy_kernel.org_app_on(${orgId}::uuid, 'finance') AS enabled`.execute(trx);
      if (appRows[0]?.enabled !== true) {
        return { ok: false, reasonCode: 'MODULE_DISABLED' };
      }
      const entity = await trx
        .selectFrom('ludy_kernel.legal_entity')
        .select(['id'])
        .where('org_id', '=', orgId)
        .where('id', '=', legalEntityId)
        .executeTakeFirst();
      if (!entity) return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      if (!entityAllowed(entity.id, flowLegalEntityId, actorCtx)) {
        return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      }
      const candidate = flowRunContext?.recurringSalesDueCandidate;
      if (candidate === 'module_disabled') {
        return { ok: false, reasonCode: 'MODULE_DISABLED' };
      }
      if (!candidate || !candidate.hasData) {
        return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      }
      // Strictly aggregate recurring sales counts and canonical decimal totals (zero customer names, invoice IDs, or line descriptions).
      values['recurringSales.legalEntityId'] = candidate.legalEntityId;
      values['recurringSales.asOfDate'] = candidate.asOfDate;
      values['recurringSales.period'] = candidate.period;
      values['recurringSales.horizonDays'] = candidate.horizonDays;
      values['recurringSales.currency'] = candidate.currency;
      values['recurringSales.bucket'] = candidate.bucket;
      values['recurringSales.bucketLabel'] = flowRecurringSalesBucketLabel(candidate.bucket, 'vi');
      values['recurringSales.activeScheduleCount'] = candidate.activeScheduleCount;
      values['recurringSales.pausedScheduleCount'] = candidate.pausedScheduleCount;
      values['recurringSales.endedScheduleCount'] = candidate.endedScheduleCount;
      values['recurringSales.dueTodayCount'] = candidate.dueTodayCount;
      values['recurringSales.dueWithinHorizonCount'] = candidate.dueWithinHorizonCount;
      values['recurringSales.dueWithinHorizonTotal'] = candidate.dueWithinHorizonTotal;
      values['recurringSales.unissuedCount'] = candidate.unissuedCount;
      values['recurringSales.unissuedTotal'] = candidate.unissuedTotal;
      values['recurringSales.overdueCount'] = candidate.overdueCount;
      values['recurringSales.failedRunCount'] = candidate.failedRunCount;
      values['recurringSales.needsReview'] = candidate.needsReview;
      values['recurringSales.truncated'] = candidate.truncated;
      values['recurringSales.hasData'] = candidate.hasData;
      return { ok: true, values, recordEntityId: entity.id, confidential: false };
    }

    case 'finance.stock_lot.expiring_soon': {
      const legalEntityId = ref.ids.legalEntityId ?? ref.recordId;
      if (!legalEntityId) return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      const { rows: appRows } = await sql<{ enabled: boolean }>`
        SELECT ludy_kernel.org_app_on(${orgId}::uuid, 'finance') AS enabled`.execute(trx);
      if (appRows[0]?.enabled !== true) {
        return { ok: false, reasonCode: 'MODULE_DISABLED' };
      }
      const entity = await trx
        .selectFrom('ludy_kernel.legal_entity')
        .select(['id'])
        .where('org_id', '=', orgId)
        .where('id', '=', legalEntityId)
        .executeTakeFirst();
      if (!entity) return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      if (!entityAllowed(entity.id, flowLegalEntityId, actorCtx)) {
        return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      }
      const candidate = flowRunContext?.stockLotExpiringCandidate;
      if (candidate === 'module_disabled') {
        return { ok: false, reasonCode: 'MODULE_DISABLED' };
      }
      if (!candidate || !candidate.hasData) {
        return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      }
      // Strictly compact non-PII aggregate counts and warnDays only (zero supplier names, lot codes, item names, or internal lot/item UUIDs).
      values['stockLot.legalEntityId'] = candidate.legalEntityId;
      values['stockLot.asOfDate'] = candidate.asOfDate;
      values['stockLot.period'] = candidate.period;
      values['stockLot.warnDays'] = candidate.warnDays;
      values['stockLot.bucket'] = candidate.bucket;
      values['stockLot.bucketLabel'] = flowStockLotExpiringBucketLabel(candidate.bucket, 'vi');
      values['stockLot.expiredCount'] = candidate.expiredCount;
      values['stockLot.expiringCount'] = candidate.expiringCount;
      values['stockLot.totalFlaggedCount'] = candidate.totalFlaggedCount;
      values['stockLot.needsReview'] = candidate.needsReview;
      values['stockLot.hasData'] = candidate.hasData;
      return { ok: true, values, recordEntityId: entity.id, confidential: false };
    }

    case 'finance.fct.unassessed_due': {
      const legalEntityId = ref.ids.legalEntityId ?? ref.recordId;
      if (!legalEntityId) return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      const { rows: appRows } = await sql<{ enabled: boolean }>`
        SELECT ludy_kernel.org_app_on(${orgId}::uuid, 'finance') AS enabled`.execute(trx);
      if (appRows[0]?.enabled !== true) {
        return { ok: false, reasonCode: 'MODULE_DISABLED' };
      }
      const entity = await trx
        .selectFrom('ludy_kernel.legal_entity')
        .select(['id'])
        .where('org_id', '=', orgId)
        .where('id', '=', legalEntityId)
        .executeTakeFirst();
      if (!entity) return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      if (!entityAllowed(entity.id, flowLegalEntityId, actorCtx)) {
        return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      }
      const candidate = flowRunContext?.fctUnassessedCandidate;
      if (candidate === 'module_disabled') {
        return { ok: false, reasonCode: 'MODULE_DISABLED' };
      }
      if (!candidate || !candidate.hasData) {
        return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      }
      // Strictly aggregate FCT counts and canonical decimal.js VND totals (zero supplier names, tax codes, invoice IDs, or free text).
      values['fct.legalEntityId'] = candidate.legalEntityId;
      values['fct.asOfDate'] = candidate.asOfDate;
      values['fct.period'] = candidate.period;
      values['fct.currency'] = candidate.currency;
      values['fct.liabilityAccount'] = candidate.liabilityAccount;
      values['fct.bucket'] = candidate.bucket;
      values['fct.bucketLabel'] = flowFctUnassessedBucketLabel(candidate.bucket, 'vi');
      values['fct.unassessedCount'] = candidate.unassessedCount;
      values['fct.unassessedTotalVnd'] = candidate.unassessedTotalVnd;
      values['fct.draftCount'] = candidate.draftCount;
      values['fct.postedCount'] = candidate.postedCount;
      values['fct.voidedCount'] = candidate.voidedCount;
      values['fct.assessmentCount'] = candidate.assessmentCount;
      values['fct.assessedBaseVnd'] = candidate.assessedBaseVnd;
      values['fct.citAmountVnd'] = candidate.citAmountVnd;
      values['fct.vatAmountVnd'] = candidate.vatAmountVnd;
      values['fct.totalTaxVnd'] = candidate.totalTaxVnd;
      values['fct.filingLifecycle'] = candidate.filingLifecycle;
      values['fct.hasReceipt'] = candidate.hasReceipt;
      values['fct.needsReview'] = candidate.needsReview;
      values['fct.truncated'] = candidate.truncated;
      values['fct.hasData'] = candidate.hasData;
      return { ok: true, values, recordEntityId: entity.id, confidential: false };
    }

    case 'finance.missing_invoices.detected': {
      const legalEntityId = ref.ids.legalEntityId ?? ref.recordId;
      if (!legalEntityId) return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      const { rows: appRows } = await sql<{ enabled: boolean }>`
        SELECT ludy_kernel.org_app_on(${orgId}::uuid, 'finance') AS enabled`.execute(trx);
      if (appRows[0]?.enabled !== true) {
        return { ok: false, reasonCode: 'MODULE_DISABLED' };
      }
      const entity = await trx
        .selectFrom('ludy_kernel.legal_entity')
        .select(['id'])
        .where('org_id', '=', orgId)
        .where('id', '=', legalEntityId)
        .executeTakeFirst();
      if (!entity) return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      if (!entityAllowed(entity.id, flowLegalEntityId, actorCtx)) {
        return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      }
      const candidate = flowRunContext?.missingInvoicesCandidate;
      if (candidate === 'module_disabled') {
        return { ok: false, reasonCode: 'MODULE_DISABLED' };
      }
      if (!candidate || !candidate.hasData) {
        return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      }
      // Strictly aggregate counts and canonical decimal.js VND totals (zero seller names, tax codes, invoice numbers/IDs, or free text).
      values['missingInvoices.legalEntityId'] = candidate.legalEntityId;
      values['missingInvoices.asOfDate'] = candidate.asOfDate;
      values['missingInvoices.period'] = candidate.period;
      values['missingInvoices.currency'] = candidate.currency;
      values['missingInvoices.bucket'] = candidate.bucket;
      values['missingInvoices.bucketLabel'] = flowMissingInvoicesBucketLabel(candidate.bucket, 'vi');
      values['missingInvoices.missingCount'] = candidate.missingCount;
      values['missingInvoices.missingTotalVnd'] = candidate.missingTotalVnd;
      values['missingInvoices.missingForeignCount'] = candidate.missingForeignCount;
      values['missingInvoices.missingUnvaluedCount'] = candidate.missingUnvaluedCount;
      values['missingInvoices.amountMismatchCount'] = candidate.amountMismatchCount;
      values['missingInvoices.amountMismatchTotalVnd'] = candidate.amountMismatchTotalVnd;
      values['missingInvoices.amountMismatchForeignCount'] = candidate.amountMismatchForeignCount;
      values['missingInvoices.inInboxCount'] = candidate.inInboxCount;
      values['missingInvoices.voidInLudyCount'] = candidate.voidInLudyCount;
      values['missingInvoices.portalInvoiceCount'] = candidate.portalInvoiceCount;
      values['missingInvoices.matchedCount'] = candidate.matchedCount;
      values['missingInvoices.totalFlaggedCount'] = candidate.totalFlaggedCount;
      values['missingInvoices.hasSkippedRows'] = candidate.hasSkippedRows;
      values['missingInvoices.needsReview'] = candidate.needsReview;
      values['missingInvoices.truncated'] = candidate.truncated;
      values['missingInvoices.hasData'] = candidate.hasData;
      return { ok: true, values, recordEntityId: entity.id, confidential: false };
    }

    case 'finance.document_request.overdue': {
      const legalEntityId = ref.ids.legalEntityId ?? ref.recordId;
      if (!legalEntityId) return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      const { rows: appRows } = await sql<{ enabled: boolean }>`
        SELECT ludy_kernel.org_app_on(${orgId}::uuid, 'finance') AS enabled`.execute(trx);
      if (appRows[0]?.enabled !== true) {
        return { ok: false, reasonCode: 'MODULE_DISABLED' };
      }
      const entity = await trx
        .selectFrom('ludy_kernel.legal_entity')
        .select(['id'])
        .where('org_id', '=', orgId)
        .where('id', '=', legalEntityId)
        .executeTakeFirst();
      if (!entity) return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      if (!entityAllowed(entity.id, flowLegalEntityId, actorCtx)) {
        return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      }
      const candidate = flowRunContext?.documentRequestOverdueCandidate;
      if (candidate === 'module_disabled') {
        return { ok: false, reasonCode: 'MODULE_DISABLED' };
      }
      if (!candidate || !candidate.hasData) {
        return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      }
      // Strictly aggregate overdue counts and day-overdue bucket metadata (zero recipient names, emails, bank line notes, or link tokens).
      values['documentRequest.legalEntityId'] = candidate.legalEntityId;
      values['documentRequest.asOfDate'] = candidate.asOfDate;
      values['documentRequest.period'] = candidate.period;
      values['documentRequest.bucket'] = candidate.bucket;
      values['documentRequest.bucketLabel'] = flowDocumentRequestOverdueBucketLabel(candidate.bucket, 'vi');
      values['documentRequest.bucketRequestCount'] = candidate.bucketRequestCount;
      values['documentRequest.overdueRequestCount'] = candidate.overdueRequestCount;
      values['documentRequest.bucketD1to3Count'] = candidate.bucketD1to3Count;
      values['documentRequest.bucketD4to7Count'] = candidate.bucketD4to7Count;
      values['documentRequest.bucketD8PlusCount'] = candidate.bucketD8PlusCount;
      values['documentRequest.openItemCount'] = candidate.openItemCount;
      values['documentRequest.pendingItemCount'] = candidate.pendingItemCount;
      values['documentRequest.receivedItemCount'] = candidate.receivedItemCount;
      values['documentRequest.receivedPendingReviewCount'] = candidate.receivedPendingReviewCount;
      values['documentRequest.reminderDueCount'] = candidate.reminderDueCount;
      values['documentRequest.hasActiveLinkCount'] = candidate.hasActiveLinkCount;
      values['documentRequest.channelEmailCount'] = candidate.channelEmailCount;
      values['documentRequest.channelLinkCount'] = candidate.channelLinkCount;
      values['documentRequest.channelZaloCopyCount'] = candidate.channelZaloCopyCount;
      values['documentRequest.maxDaysOverdue'] = candidate.maxDaysOverdue;
      values['documentRequest.oldestDueDate'] = candidate.oldestDueDate;
      values['documentRequest.needsReview'] = candidate.needsReview;
      values['documentRequest.hasData'] = candidate.hasData;
      return { ok: true, values, recordEntityId: entity.id, confidential: false };
    }

    case 'finance.balance_confirmation.disputed_unhandled': {
      const legalEntityId = ref.ids.legalEntityId ?? ref.recordId;
      if (!legalEntityId) return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      const { rows: appRows } = await sql<{ enabled: boolean }>`
        SELECT ludy_kernel.org_app_on(${orgId}::uuid, 'finance') AS enabled`.execute(trx);
      if (appRows[0]?.enabled !== true) {
        return { ok: false, reasonCode: 'MODULE_DISABLED' };
      }
      const entity = await trx
        .selectFrom('ludy_kernel.legal_entity')
        .select(['id'])
        .where('org_id', '=', orgId)
        .where('id', '=', legalEntityId)
        .executeTakeFirst();
      if (!entity) return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      if (!entityAllowed(entity.id, flowLegalEntityId, actorCtx)) {
        return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      }
      const candidate = flowRunContext?.balanceConfirmationDisputedCandidate;
      if (candidate === 'module_disabled') {
        return { ok: false, reasonCode: 'MODULE_DISABLED' };
      }
      if (!candidate || !candidate.hasData) {
        return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      }
      // Strictly aggregate counts by escalation bucket and direction 131/331 (zero party names,
      // tax codes, responder names, dispute notes, claimed amounts, token hashes, or request IDs).
      values['balanceConfirmation.legalEntityId'] = candidate.legalEntityId;
      values['balanceConfirmation.asOfDate'] = candidate.asOfDate;
      values['balanceConfirmation.period'] = candidate.period;
      values['balanceConfirmation.bucket'] = candidate.bucket;
      values['balanceConfirmation.bucketLabel'] = flowBalanceConfirmationDisputedBucketLabel(
        candidate.bucket,
        'vi',
      );
      values['balanceConfirmation.bucketRequestCount'] = candidate.bucketRequestCount;
      values['balanceConfirmation.disputedTotalCount'] = candidate.disputedTotalCount;
      values['balanceConfirmation.triageFailedCount'] = candidate.triageFailedCount;
      values['balanceConfirmation.triagePendingStaleCount'] = candidate.triagePendingStaleCount;
      values['balanceConfirmation.disputedD4to7Count'] = candidate.disputedD4to7Count;
      values['balanceConfirmation.disputedD8PlusCount'] = candidate.disputedD8PlusCount;
      values['balanceConfirmation.triageCompletedCount'] = candidate.triageCompletedCount;
      values['balanceConfirmation.direction131Count'] = candidate.direction131Count;
      values['balanceConfirmation.direction331Count'] = candidate.direction331Count;
      values['balanceConfirmation.maxDaysDisputed'] = candidate.maxDaysDisputed;
      values['balanceConfirmation.oldestRespondedDate'] = candidate.oldestRespondedDate;
      values['balanceConfirmation.needsReview'] = candidate.needsReview;
      values['balanceConfirmation.hasData'] = candidate.hasData;
      return { ok: true, values, recordEntityId: entity.id, confidential: false };
    }

    case 'finance.einvoice_notice.pending_followup': {
      const legalEntityId = ref.ids.legalEntityId ?? ref.recordId;
      if (!legalEntityId) return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      const { rows: appRows } = await sql<{ enabled: boolean }>`
        SELECT ludy_kernel.org_app_on(${orgId}::uuid, 'finance') AS enabled`.execute(trx);
      if (appRows[0]?.enabled !== true) {
        return { ok: false, reasonCode: 'MODULE_DISABLED' };
      }
      // VN-only gating: global localization pack orgs emit zero candidates.
      const { rows: tenantRows } = await sql<{ localization_pack: string | null }>`
        SELECT localization_pack FROM ludy_kernel.tenant WHERE org_id = ${orgId}::uuid`.execute(trx);
      if ((tenantRows[0]?.localization_pack ?? 'vn').trim().toLowerCase() === 'global') {
        return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      }
      const entity = await trx
        .selectFrom('ludy_kernel.legal_entity')
        .select(['id'])
        .where('org_id', '=', orgId)
        .where('id', '=', legalEntityId)
        .executeTakeFirst();
      if (!entity) return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      if (!entityAllowed(entity.id, flowLegalEntityId, actorCtx)) {
        return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      }
      const candidate = flowRunContext?.einvoiceNoticePendingCandidate;
      if (candidate === 'module_disabled') {
        return { ok: false, reasonCode: 'MODULE_DISABLED' };
      }
      if (!candidate || !candidate.hasData) {
        return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      }
      // Strictly aggregate counts by aging bucket, error field, and todo state (zero correct_text,
      // party names, invoice numbers, mail IDs, or notice/draft UUIDs).
      values['einvoiceNotice.legalEntityId'] = candidate.legalEntityId;
      values['einvoiceNotice.asOfDate'] = candidate.asOfDate;
      values['einvoiceNotice.period'] = candidate.period;
      values['einvoiceNotice.bucket'] = candidate.bucket;
      values['einvoiceNotice.bucketLabel'] = flowEinvoiceNoticePendingBucketLabel(
        candidate.bucket,
        'vi',
      );
      values['einvoiceNotice.bucketNoticeCount'] = candidate.bucketNoticeCount;
      values['einvoiceNotice.pendingTotalCount'] = candidate.pendingTotalCount;
      values['einvoiceNotice.buyerNoticeTodoCount'] = candidate.buyerNoticeTodoCount;
      values['einvoiceNotice.buyerNoticeMailLinkedCount'] = candidate.buyerNoticeMailLinkedCount;
      values['einvoiceNotice.formTodoCount'] = candidate.formTodoCount;
      values['einvoiceNotice.bothTodoCount'] = candidate.bothTodoCount;
      values['einvoiceNotice.fieldBuyerNameCount'] = candidate.fieldBuyerNameCount;
      values['einvoiceNotice.fieldBuyerAddressCount'] = candidate.fieldBuyerAddressCount;
      values['einvoiceNotice.fieldAmountInWordsCount'] = candidate.fieldAmountInWordsCount;
      values['einvoiceNotice.bucketD1to3Count'] = candidate.bucketD1to3Count;
      values['einvoiceNotice.bucketD4to7Count'] = candidate.bucketD4to7Count;
      values['einvoiceNotice.bucketD8PlusCount'] = candidate.bucketD8PlusCount;
      values['einvoiceNotice.maxDaysPending'] = candidate.maxDaysPending;
      values['einvoiceNotice.oldestCreatedDate'] = candidate.oldestCreatedDate;
      values['einvoiceNotice.needsReview'] = candidate.needsReview;
      values['einvoiceNotice.hasData'] = candidate.hasData;
      return { ok: true, values, recordEntityId: entity.id, confidential: false };
    }

    case 'finance.misa_amis_push.attention_needed': {
      const legalEntityId = ref.ids.legalEntityId ?? ref.recordId;
      if (!legalEntityId) return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      const { rows: appRows } = await sql<{ enabled: boolean }>`
        SELECT ludy_kernel.org_app_on(${orgId}::uuid, 'finance') AS enabled`.execute(trx);
      if (appRows[0]?.enabled !== true) {
        return { ok: false, reasonCode: 'MODULE_DISABLED' };
      }
      const entity = await trx
        .selectFrom('ludy_kernel.legal_entity')
        .select(['id'])
        .where('org_id', '=', orgId)
        .where('id', '=', legalEntityId)
        .executeTakeFirst();
      if (!entity) return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      if (!entityAllowed(entity.id, flowLegalEntityId, actorCtx)) {
        return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      }
      const candidate = flowRunContext?.misaAmisPushAttentionCandidate;
      if (candidate === 'module_disabled') {
        return { ok: false, reasonCode: 'MODULE_DISABLED' };
      }
      if (!candidate || !candidate.hasData) {
        return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      }
      // Strictly aggregate counts by escalation bucket and source_type (zero reason text,
      // org_refid, org_refno, party names, amounts, payload digests, params, or row/source/connection UUIDs).
      values['misaAmisPush.legalEntityId'] = candidate.legalEntityId;
      values['misaAmisPush.asOfDate'] = candidate.asOfDate;
      values['misaAmisPush.period'] = candidate.period;
      values['misaAmisPush.bucket'] = candidate.bucket;
      values['misaAmisPush.bucketLabel'] = flowMisaAmisPushAttentionBucketLabel(
        candidate.bucket,
        'vi',
      );
      values['misaAmisPush.bucketPushCount'] = candidate.bucketPushCount;
      values['misaAmisPush.attentionTotalCount'] = candidate.attentionTotalCount;
      values['misaAmisPush.ambiguousOver3dCount'] = candidate.ambiguousOver3dCount;
      values['misaAmisPush.sentOver24hCount'] = candidate.sentOver24hCount;
      values['misaAmisPush.failedOrRefusedCount'] = candidate.failedOrRefusedCount;
      values['misaAmisPush.failedCount'] = candidate.failedCount;
      values['misaAmisPush.refusedCount'] = candidate.refusedCount;
      values['misaAmisPush.stuckQueuedOrSendingCount'] = candidate.stuckQueuedOrSendingCount;
      values['misaAmisPush.stuckQueuedCount'] = candidate.stuckQueuedCount;
      values['misaAmisPush.stuckSendingCount'] = candidate.stuckSendingCount;
      values['misaAmisPush.cashVoucherCount'] = candidate.cashVoucherCount;
      values['misaAmisPush.purchaseDocumentCount'] = candidate.purchaseDocumentCount;
      values['misaAmisPush.salesDocumentCount'] = candidate.salesDocumentCount;
      values['misaAmisPush.maxDaysPending'] = candidate.maxDaysPending;
      values['misaAmisPush.oldestPendingDate'] = candidate.oldestPendingDate;
      values['misaAmisPush.needsReview'] = candidate.needsReview;
      values['misaAmisPush.hasData'] = candidate.hasData;
      return { ok: true, values, recordEntityId: entity.id, confidential: false };
    }

    case 'finance.bank_feed.sync_attention': {
      const legalEntityId = ref.ids.legalEntityId ?? ref.recordId;
      if (!legalEntityId) return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      const { rows: appRows } = await sql<{ enabled: boolean }>`
        SELECT ludy_kernel.org_app_on(${orgId}::uuid, 'finance') AS enabled`.execute(trx);
      if (appRows[0]?.enabled !== true) {
        return { ok: false, reasonCode: 'MODULE_DISABLED' };
      }
      const entity = await trx
        .selectFrom('ludy_kernel.legal_entity')
        .select(['id'])
        .where('org_id', '=', orgId)
        .where('id', '=', legalEntityId)
        .executeTakeFirst();
      if (!entity) return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      if (!entityAllowed(entity.id, flowLegalEntityId, actorCtx)) {
        return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      }
      const candidate = flowRunContext?.bankFeedSyncAttentionCandidate;
      if (candidate === 'module_disabled') {
        return { ok: false, reasonCode: 'MODULE_DISABLED' };
      }
      if (!candidate || !candidate.hasData) {
        return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      }
      // Strictly closed outcome-bucket counts (zero bank_account, external_account_id,
      // account_number, cursor, display_name, status_reason, or connection/row UUIDs).
      values['bankFeed.legalEntityId'] = candidate.legalEntityId;
      values['bankFeed.asOfDate'] = candidate.asOfDate;
      values['bankFeed.period'] = candidate.period;
      values['bankFeed.bucket'] = candidate.bucket;
      values['bankFeed.bucketLabel'] = flowBankFeedSyncAttentionBucketLabel(
        candidate.bucket,
        'vi',
      );
      values['bankFeed.bucketAccountCount'] = candidate.bucketAccountCount;
      values['bankFeed.attentionTotalCount'] = candidate.attentionTotalCount;
      values['bankFeed.actionRequiredCount'] = candidate.actionRequiredCount;
      values['bankFeed.connectionInactiveCount'] = candidate.connectionInactiveCount;
      values['bankFeed.credentialsCount'] = candidate.credentialsCount;
      values['bankFeed.clockCount'] = candidate.clockCount;
      values['bankFeed.configCount'] = candidate.configCount;
      values['bankFeed.badPageCount'] = candidate.badPageCount;
      values['bankFeed.tooManyLinesCount'] = candidate.tooManyLinesCount;
      values['bankFeed.transientFailureCount'] = candidate.transientFailureCount;
      values['bankFeed.rateLimitedCount'] = candidate.rateLimitedCount;
      values['bankFeed.upstreamCount'] = candidate.upstreamCount;
      values['bankFeed.staleOrNeverSyncedCount'] = candidate.staleOrNeverSyncedCount;
      values['bankFeed.staleSyncedCount'] = candidate.staleSyncedCount;
      values['bankFeed.neverSyncedCount'] = candidate.neverSyncedCount;
      values['bankFeed.maxDaysStale'] = candidate.maxDaysStale;
      values['bankFeed.oldestPendingDate'] = candidate.oldestPendingDate;
      values['bankFeed.needsReview'] = candidate.needsReview;
      values['bankFeed.hasData'] = candidate.hasData;
      return { ok: true, values, recordEntityId: entity.id, confidential: false };
    }

    case 'finance.einvoice_draft.stuck_or_failed': {
      const legalEntityId = ref.ids.legalEntityId ?? ref.recordId;
      if (!legalEntityId) return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      const { rows: appRows } = await sql<{ enabled: boolean }>`
        SELECT ludy_kernel.org_app_on(${orgId}::uuid, 'finance') AS enabled`.execute(trx);
      if (appRows[0]?.enabled !== true) {
        return { ok: false, reasonCode: 'MODULE_DISABLED' };
      }
      const entity = await trx
        .selectFrom('ludy_kernel.legal_entity')
        .select(['id'])
        .where('org_id', '=', orgId)
        .where('id', '=', legalEntityId)
        .executeTakeFirst();
      if (!entity) return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      if (!entityAllowed(entity.id, flowLegalEntityId, actorCtx)) {
        return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      }
      const candidate = flowRunContext?.einvoiceDraftHealthCandidate;
      if (candidate === 'module_disabled') {
        return { ok: false, reasonCode: 'MODULE_DISABLED' };
      }
      if (!candidate || !candidate.hasData) {
        return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      }
      // Strictly aggregate counts by escalation bucket and state (zero tax codes, buyer names/emails,
      // addresses, identities, amounts, error codes/messages, issued numbers, provider refs, or UUIDs).
      values['einvoiceDraft.legalEntityId'] = candidate.legalEntityId;
      values['einvoiceDraft.asOfDate'] = candidate.asOfDate;
      values['einvoiceDraft.period'] = candidate.period;
      values['einvoiceDraft.bucket'] = candidate.bucket;
      values['einvoiceDraft.bucketLabel'] = flowEinvoiceDraftHealthBucketLabel(
        candidate.bucket,
        'vi',
      );
      values['einvoiceDraft.bucketDraftCount'] = candidate.bucketDraftCount;
      values['einvoiceDraft.attentionTotalCount'] = candidate.attentionTotalCount;
      values['einvoiceDraft.failedOrRejectedCount'] = candidate.failedOrRejectedCount;
      values['einvoiceDraft.failedCount'] = candidate.failedCount;
      values['einvoiceDraft.rejectedCount'] = candidate.rejectedCount;
      values['einvoiceDraft.releasedWithErrorCount'] = candidate.releasedWithErrorCount;
      values['einvoiceDraft.stuckSubmittingOrPendingCount'] =
        candidate.stuckSubmittingOrPendingCount;
      values['einvoiceDraft.stuckSubmittingCount'] = candidate.stuckSubmittingCount;
      values['einvoiceDraft.stuckPendingCount'] = candidate.stuckPendingCount;
      values['einvoiceDraft.issuedMissingFilesCount'] = candidate.issuedMissingFilesCount;
      values['einvoiceDraft.missingXmlCount'] = candidate.missingXmlCount;
      values['einvoiceDraft.missingPdfCount'] = candidate.missingPdfCount;
      values['einvoiceDraft.maxDaysPending'] = candidate.maxDaysPending;
      values['einvoiceDraft.oldestPendingDate'] = candidate.oldestPendingDate;
      values['einvoiceDraft.needsReview'] = candidate.needsReview;
      values['einvoiceDraft.hasData'] = candidate.hasData;
      return { ok: true, values, recordEntityId: entity.id, confidential: false };
    }

    case 'finance.stock_count.draft_overdue': {
      const legalEntityId = ref.ids.legalEntityId ?? ref.recordId;
      if (!legalEntityId) return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      const { rows: appRows } = await sql<{ enabled: boolean }>`
        SELECT ludy_kernel.org_app_on(${orgId}::uuid, 'finance') AS enabled`.execute(trx);
      if (appRows[0]?.enabled !== true) {
        return { ok: false, reasonCode: 'MODULE_DISABLED' };
      }
      const entity = await trx
        .selectFrom('ludy_kernel.legal_entity')
        .select(['id'])
        .where('org_id', '=', orgId)
        .where('id', '=', legalEntityId)
        .executeTakeFirst();
      if (!entity) return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      if (!entityAllowed(entity.id, flowLegalEntityId, actorCtx)) {
        return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      }
      const candidate = flowRunContext?.stockCountDraftOverdueCandidate;
      if (candidate === 'module_disabled') {
        return { ok: false, reasonCode: 'MODULE_DISABLED' };
      }
      if (!candidate || !candidate.hasData) {
        return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      }
      // Strictly non-PII aggregate counts by age bucket (zero notes, amounts, item names,
      // loss norms, or row/warehouse/user/voucher UUIDs).
      values['stockCount.legalEntityId'] = candidate.legalEntityId;
      values['stockCount.asOfDate'] = candidate.asOfDate;
      values['stockCount.period'] = candidate.period;
      values['stockCount.bucket'] = candidate.bucket;
      values['stockCount.bucketLabel'] = flowStockCountDraftOverdueBucketLabel(
        candidate.bucket,
        'vi',
      );
      values['stockCount.bucketDraftCount'] = candidate.bucketDraftCount;
      values['stockCount.attentionTotalCount'] = candidate.attentionTotalCount;
      values['stockCount.overdue30dCount'] = candidate.overdue30dCount;
      values['stockCount.overdue14dCount'] = candidate.overdue14dCount;
      values['stockCount.overdue7dCount'] = candidate.overdue7dCount;
      values['stockCount.priorMonthDraftCount'] = candidate.priorMonthDraftCount;
      values['stockCount.priorMonthTotalCount'] = candidate.priorMonthTotalCount;
      values['stockCount.closedMonthDraftCount'] = candidate.closedMonthDraftCount;
      values['stockCount.maxDaysOld'] = candidate.maxDaysOld;
      values['stockCount.oldestCountDate'] = candidate.oldestCountDate;
      values['stockCount.needsReview'] = candidate.needsReview;
      values['stockCount.hasData'] = candidate.hasData;
      return { ok: true, values, recordEntityId: entity.id, confidential: false };
    }

    case 'finance.disbursement_batch.attention_needed': {
      if (actorCtx.role !== 'owner' && actorCtx.role !== 'admin') {
        return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      }
      const legalEntityId = ref.ids.legalEntityId ?? ref.recordId;
      if (!legalEntityId) return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      const { rows: appRows } = await sql<{ enabled: boolean }>`
        SELECT ludy_kernel.org_app_on(${orgId}::uuid, 'finance') AS enabled`.execute(trx);
      if (appRows[0]?.enabled !== true) {
        return { ok: false, reasonCode: 'MODULE_DISABLED' };
      }
      const entity = await trx
        .selectFrom('ludy_kernel.legal_entity')
        .select(['id'])
        .where('org_id', '=', orgId)
        .where('id', '=', legalEntityId)
        .executeTakeFirst();
      if (!entity) return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      if (!entityAllowed(entity.id, flowLegalEntityId, actorCtx)) {
        return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      }
      const candidate = flowRunContext?.disbursementBatchAttentionCandidate;
      if (candidate === 'module_disabled') {
        return { ok: false, reasonCode: 'MODULE_DISABLED' };
      }
      if (!candidate || !candidate.hasData) {
        return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      }
      // Strictly non-PII aggregate counts and decimal-string VND totals by status bucket
      // (zero vendor names, bank accounts, references, error text, or batch/proposal/user UUIDs).
      values['disbursementBatch.legalEntityId'] = candidate.legalEntityId;
      values['disbursementBatch.asOfDate'] = candidate.asOfDate;
      values['disbursementBatch.period'] = candidate.period;
      values['disbursementBatch.bucket'] = candidate.bucket;
      values['disbursementBatch.bucketLabel'] = flowDisbursementBatchAttentionBucketLabel(
        candidate.bucket,
        'vi',
      );
      values['disbursementBatch.bucketBatchCount'] = candidate.bucketBatchCount;
      values['disbursementBatch.bucketTotalVnd'] = candidate.bucketTotalVnd;
      values['disbursementBatch.attentionTotalCount'] = candidate.attentionTotalCount;
      values['disbursementBatch.attentionTotalVnd'] = candidate.attentionTotalVnd;
      values['disbursementBatch.ambiguousCount'] = candidate.ambiguousCount;
      values['disbursementBatch.ambiguousTotalVnd'] = candidate.ambiguousTotalVnd;
      values['disbursementBatch.failedCount'] = candidate.failedCount;
      values['disbursementBatch.failedTotalVnd'] = candidate.failedTotalVnd;
      values['disbursementBatch.partialCount'] = candidate.partialCount;
      values['disbursementBatch.partialTotalVnd'] = candidate.partialTotalVnd;
      values['disbursementBatch.stuckQueuedCount'] = candidate.stuckQueuedCount;
      values['disbursementBatch.stuckSubmittingCount'] = candidate.stuckSubmittingCount;
      values['disbursementBatch.stuckTotalCount'] = candidate.stuckTotalCount;
      values['disbursementBatch.stuckTotalVnd'] = candidate.stuckTotalVnd;
      values['disbursementBatch.maxHoursWaiting'] = candidate.maxHoursWaiting;
      values['disbursementBatch.oldestBatchDate'] = candidate.oldestBatchDate;
      values['disbursementBatch.needsReview'] = candidate.needsReview;
      values['disbursementBatch.hasData'] = candidate.hasData;
      return { ok: true, values, recordEntityId: entity.id, confidential: false };
    }

    case 'projects.task.created': {
      const taskId = ref.ids.taskId ?? ref.recordId;
      if (!taskId) return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      const task = await trx
        .selectFrom('ludy_kernel.task')
        .select(['id', 'status', 'legal_entity_id', 'assignee_position_id'])
        .where('org_id', '=', orgId)
        .where('id', '=', taskId)
        .executeTakeFirst();
      if (!task) return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      if (!entityAllowed(task.legal_entity_id, flowLegalEntityId, actorCtx)) {
        return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      }
      const projTask = await trx
        .selectFrom('ludy_projects.project_task')
        .select(['project_id', 'priority', 'issue_type'])
        .where('org_id', '=', orgId)
        .where('task_id', '=', task.id)
        .executeTakeFirst();
      let assigneeUserId: string | null = null;
      if (task.assignee_position_id) {
        const pos = await trx
          .selectFrom('ludy_kernel.position')
          .select(['holder_user_id'])
          .where('org_id', '=', orgId)
          .where('id', '=', task.assignee_position_id)
          .executeTakeFirst();
        assigneeUserId = pos?.holder_user_id ?? null;
      }
      values['task.id'] = task.id;
      values['task.status'] = task.status;
      if (assigneeUserId) values['task.assigneeUserId'] = assigneeUserId;
      let restrictedProject: FlowRestrictedSource | null = null;
      if (projTask) {
        values['task.projectId'] = projTask.project_id;
        values['task.priority'] = projTask.priority;
        values['task.issueType'] = projTask.issue_type;
        const proj = await trx
          .selectFrom('ludy_projects.project')
          .select(['visibility', 'owner_user_id'])
          .where('org_id', '=', orgId)
          .where('id', '=', projTask.project_id)
          .executeTakeFirst();
        if (!proj) return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
        if (proj.visibility !== 'org') {
          restrictedProject = {
            kind: 'project',
            projectId: projTask.project_id,
            ownerUserId: proj.owner_user_id,
          };
        }
      }
      return {
        ok: true,
        values,
        recordEntityId: task.legal_entity_id,
        confidential: restrictedProject !== null,
        restrictedSource: restrictedProject,
      };
    }

    case 'projects.cycle.completed': {
      const cycleId = ref.ids.cycleId ?? ref.recordId;
      if (!cycleId) return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      const cycle = await trx
        .selectFrom('ludy_projects.project_cycle')
        .select(['id', 'project_id'])
        .where('org_id', '=', orgId)
        .where('id', '=', cycleId)
        .executeTakeFirst();
      if (!cycle) return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      const cycleProj = await trx
        .selectFrom('ludy_projects.project')
        .select(['visibility', 'owner_user_id'])
        .where('org_id', '=', orgId)
        .where('id', '=', cycle.project_id)
        .executeTakeFirst();
      if (!cycleProj) return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      // Read completed-cycle metrics from project_cycle_snapshot so carried-over or later-reopened tasks stay accurate.
      const counts = await trx
        .selectFrom('ludy_projects.project_cycle_snapshot as s')
        .select([
          sql<number>`count(*)::int`.as('total'),
          sql<number>`count(*) FILTER (WHERE s.task_status = 'done')::int`.as('completed'),
        ])
        .where('s.org_id', '=', orgId)
        .where('s.project_id', '=', cycle.project_id)
        .where('s.cycle_id', '=', cycle.id)
        .executeTakeFirst();
      values['cycle.id'] = cycle.id;
      values['cycle.projectId'] = cycle.project_id;
      values['cycle.totalCount'] = counts?.total ?? 0;
      values['cycle.completedCount'] = counts?.completed ?? 0;
      const isPrivateCycleProject = cycleProj !== undefined && cycleProj.visibility !== 'org';
      return {
        ok: true,
        values,
        recordEntityId: null,
        confidential: isPrivateCycleProject,
        restrictedSource: isPrivateCycleProject
          ? { kind: 'project', projectId: cycle.project_id, ownerUserId: cycleProj.owner_user_id }
          : null,
      };
    }

    case 'projects.budget.threshold_crossed': {
      const projectId = ref.ids.projectId ?? ref.recordId;
      if (!projectId) return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      const project = await trx
        .selectFrom('ludy_projects.project')
        .select([
          'id',
          'visibility',
          'owner_user_id',
          'cost_alert_tier',
          'budget_currency',
          'budget_amount',
          'default_hourly_cost_rate',
        ])
        .where('org_id', '=', orgId)
        .where('id', '=', projectId)
        .executeTakeFirst();
      if (!project) return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      values['budget.projectId'] = project.id;
      values['budget.costAlertTier'] = project.cost_alert_tier ?? ref.scalars.costAlertTier ?? null;
      values['budget.currency'] = project.budget_currency;
      if (ref.scalars.usedPercent !== null && ref.scalars.usedPercent !== undefined) {
        values['budget.usedPercent'] = ref.scalars.usedPercent;
      } else if (project.budget_amount !== null) {
        const budgetDec = money(project.budget_amount);
        if (budgetDec.greaterThan(0)) {
          const [{ rows: timeRows }, { rows: expenseRows }, { rows: materialRows }] = await Promise.all([
            sql<{ labor_cost_amount: string }>`
              SELECT COALESCE(
                pg_catalog.sum(
                  pg_catalog.round(
                    (te.duration_minutes::numeric * COALESCE(te.cost_rate, p.default_hourly_cost_rate, 0)) / 60,
                    4
                  )
                ),
                0
              )::text AS labor_cost_amount
              FROM ludy_projects.time_entry te
              JOIN ludy_projects.project p
                ON p.org_id = te.org_id
               AND p.id = te.project_id
              WHERE te.org_id = ${orgId}::uuid
                AND te.project_id = ${project.id}::uuid
                AND te.ended_at IS NOT NULL
                AND te.duration_minutes IS NOT NULL
                AND te.duration_minutes > 0`.execute(trx),
            sql<{ expense_total_amount: string }>`
              SELECT COALESCE(pg_catalog.sum(pe.amount), 0)::text AS expense_total_amount
              FROM ludy_projects.project_expense pe
              WHERE pe.org_id = ${orgId}::uuid
                AND pe.project_id = ${project.id}::uuid
                AND pe.currency = ${project.budget_currency}`.execute(trx),
            sql<{ material_cost_amount: string }>`
              SELECT COALESCE(
                pg_catalog.sum(
                  pg_catalog.round(GREATEST(0::numeric, pmi.quantity - pmi.returned_quantity) * pmi.unit_cost, 4)
                ),
                0
              )::text AS material_cost_amount
              FROM ludy_projects.project_material_issue pmi
              WHERE pmi.org_id = ${orgId}::uuid
                AND pmi.project_id = ${project.id}::uuid
                AND pmi.currency = ${project.budget_currency}
                AND pmi.status <> 'voided'`.execute(trx),
          ]);
          const totalCostDec = money(timeRows[0]?.labor_cost_amount ?? '0')
            .plus(money(expenseRows[0]?.expense_total_amount ?? '0'))
            .plus(money(materialRows[0]?.material_cost_amount ?? '0'))
            .toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
          values['budget.usedPercent'] = totalCostDec
            .mul(100)
            .div(budgetDec)
            .toDecimalPlaces(2, Decimal.ROUND_HALF_UP)
            .toNumber();
        }
      }
      const isPrivateProject = project.visibility !== 'org';
      return {
        ok: true,
        values,
        recordEntityId: null,
        confidential: isPrivateProject,
        restrictedSource: isPrivateProject
          ? { kind: 'project', projectId: project.id, ownerUserId: project.owner_user_id }
          : null,
      };
    }

    case 'meetings.minutes.published': {
      const meetingId = ref.ids.meetingId ?? ref.recordId;
      if (!meetingId) return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      // Read via SystemActor SECURITY DEFINER snapshot helper (meeting_read RLS only allows 'user'/'agent' actors).
      const { rows } = await sql<{
        id: string;
        visibility: string;
        action_item_count: number;
        has_deal: boolean;
        has_project: boolean;
      }>`
        SELECT id, visibility, action_item_count, has_deal, has_project
        FROM ludy_kernel.automation_meeting_snapshot(${meetingId}::uuid, ${actorCtx.userId}::uuid)
      `.execute(trx);
      const meeting = rows[0];
      if (!meeting) return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      const isPrivate = meeting.visibility !== 'org';
      values['meeting.id'] = meeting.id;
      values['meeting.visibility'] = meeting.visibility;
      values['meeting.actionItemCount'] = meeting.action_item_count;
      values['meeting.hasDeal'] = meeting.has_deal;
      values['meeting.hasProject'] = meeting.has_project;
      return {
        ok: true,
        values,
        recordEntityId: null,
        confidential: isPrivate,
        restrictedSource: isPrivate ? { kind: 'meeting', meetingId: meeting.id } : null,
      };
    }

    case 'hr.leave.approved': {
      const leaveId = ref.ids.leaveRequestId ?? ref.recordId;
      if (!leaveId) return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      // Read via SystemActor SECURITY DEFINER snapshot helper (hr_leave_request_select RLS requires ctx_actor_type() = 'user').
      const { rows } = await sql<{
        id: string;
        employee_id: string;
        employee_user_id: string | null;
        days: string;
        kind: string;
        department_id: string | null;
        legal_entity_id: string;
        start_on: string | Date;
        end_on: string | Date;
      }>`
        SELECT id, employee_id, employee_user_id, days, kind, department_id, legal_entity_id, start_on, end_on
        FROM ludy_kernel.automation_hr_leave_snapshot(${leaveId}::uuid)
      `.execute(trx);
      const leave = rows[0];
      if (!leave) return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      if (!entityAllowed(leave.legal_entity_id, flowLegalEntityId, actorCtx)) {
        return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      }
      values['leave.id'] = leave.id;
      values['leave.employeeId'] = leave.employee_id;
      if (leave.employee_user_id) values['leave.employeeUserId'] = leave.employee_user_id;
      values['leave.daysCount'] = Number(leave.days);
      values['leave.kind'] = leave.kind;
      values['leave.departmentId'] = leave.department_id;
      values['leave.legalEntityId'] = leave.legal_entity_id;
      values['leave.startOn'] =
        typeof leave.start_on === 'string'
          ? leave.start_on.slice(0, 10)
          : new Date(leave.start_on).toISOString().slice(0, 10);
      values['leave.endOn'] =
        typeof leave.end_on === 'string'
          ? leave.end_on.slice(0, 10)
          : new Date(leave.end_on).toISOString().slice(0, 10);
      return { ok: true, values, recordEntityId: leave.legal_entity_id, confidential: false };
    }

    case 'hr.approval.waiting': {
      const legalEntityId = ref.ids.legalEntityId;
      const requestKind =
        typeof ref.scalars.requestKind === 'string' &&
        FLOW_HR_APPROVAL_REQUEST_KINDS.has(ref.scalars.requestKind)
          ? ref.scalars.requestKind
          : null;
      if (!legalEntityId || !requestKind) return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      const entity = await trx
        .selectFrom('ludy_kernel.legal_entity')
        .select(['id'])
        .where('org_id', '=', orgId)
        .where('id', '=', legalEntityId)
        .executeTakeFirst();
      if (!entity) return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      if (!entityAllowed(entity.id, flowLegalEntityId, actorCtx)) {
        return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      }
      // Strictly content-free, PDPL-safe context: requestKind and legalEntityId only
      // (zero names, salaries, emails, CCCD, reasons, or request/user UUIDs).
      values['approval.requestKind'] = requestKind;
      values['approval.legalEntityId'] = entity.id;
      return { ok: true, values, recordEntityId: entity.id, confidential: true };
    }

    case 'hr.payslip.published': {
      const runId = ref.ids.runId ?? ref.recordId;
      if (!runId) return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      // Read via SystemActor SECURITY DEFINER snapshot helper (hr_payroll_run_select RLS requires ctx_actor_type() = 'user').
      const { rows } = await sql<{
        id: string;
        month: string;
        legal_entity_id: string;
      }>`
        SELECT id, month, legal_entity_id
        FROM ludy_kernel.automation_hr_payroll_run_snapshot(${runId}::uuid)
      `.execute(trx);
      const run = rows[0];
      if (!run) return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      if (!entityAllowed(run.legal_entity_id, flowLegalEntityId, actorCtx)) {
        return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      }
      values['payroll.runId'] = run.id;
      values['payroll.period'] = run.month;
      values['payroll.legalEntityId'] = run.legal_entity_id;
      return { ok: true, values, recordEntityId: run.legal_entity_id, confidential: true };
    }

    case 'hr.probation.ending_soon':
    case 'hr.contract.expiring_soon': {
      const employeeId = ref.ids.employeeId ?? ref.recordId;
      if (!employeeId) return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      const kind = triggerEvent === 'hr.probation.ending_soon' ? 'probation' : 'contract';
      const asOfDate = vietnamDateIso(new Date());
      // Strictly non-PII worker snapshot (zero names, salary, CCCD, BHXH, or bank accounts).
      const { rows } = await sql<HrLifecycleSnapshotRow>`
        SELECT
          employee_id,
          employment_id,
          legal_entity_id,
          effective_from,
          due_date,
          days_left,
          contract_type,
          term_months,
          fixed_term_sequence,
          consecutive_fixed_term_count,
          latest_probation_decision,
          art20_cap_reached
        FROM ludy_hr.flow_lifecycle_candidates_snapshot(
          ${kind}::text,
          ${asOfDate}::date,
          ${flowLegalEntityId}::uuid,
          ${kind === 'probation' ? 60 : 30}::integer,
          1::integer,
          ${employeeId}::uuid,
          NULL::text[]
        )
      `.execute(trx);
      const row = rows[0];
      if (!row) return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      if (!entityAllowed(row.legal_entity_id, flowLegalEntityId, actorCtx)) {
        return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      }
      const dueDate = normalizeSqlDateIso(row.due_date);
      // Reject stale queued/resumed runs if the employee's due date changed (renewed/converted/extended).
      if (typeof ref.scalars.dueDate === 'string' && ref.scalars.dueDate !== dueDate) {
        return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      }
      if (kind === 'probation') {
        const daysLeft = Number(row.days_left);
        values['probation.employeeId'] = row.employee_id;
        values['probation.employmentId'] = row.employment_id;
        values['probation.legalEntityId'] = row.legal_entity_id;
        values['probation.dueDate'] = dueDate;
        values['probation.daysLeft'] = daysLeft;
        values['probation.daysLeftBucket'] = probationDaysLeftBucketOf(daysLeft);
        values['probation.latestDecision'] = row.latest_probation_decision;
      } else {
        const daysLeft = Number(row.days_left);
        values['contract.employeeId'] = row.employee_id;
        values['contract.employmentId'] = row.employment_id;
        values['contract.legalEntityId'] = row.legal_entity_id;
        values['contract.contractType'] = row.contract_type;
        values['contract.termMonths'] = row.term_months;
        values['contract.dueDate'] = dueDate;
        values['contract.daysLeft'] = daysLeft;
        values['contract.daysLeftBucket'] = contractDaysLeftBucketOf(daysLeft);
        values['contract.fixedTermSequence'] = row.fixed_term_sequence;
        values['contract.consecutiveFixedTermCount'] = Number(row.consecutive_fixed_term_count);
        values['contract.art20CapReached'] = row.art20_cap_reached === true;
      }
      return { ok: true, values, recordEntityId: row.legal_entity_id, confidential: false };
    }

    case 'hr.journey.overdue': {
      // Strictly owner/admin scoped and confidential: zero title, description, employeeId, names, or salary.
      if (actorCtx.role !== 'owner' && actorCtx.role !== 'admin') {
        return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      }
      const journeyItemId = ref.ids.journeyItemId ?? ref.recordId;
      if (!journeyItemId) return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      const cfg = flowRunContext?.triggerConfig;
      const minDaysOverdue =
        typeof cfg?.minDaysOverdue === 'number' &&
        Number.isFinite(cfg.minDaysOverdue) &&
        cfg.minDaysOverdue >= 1
          ? Math.min(Math.floor(cfg.minDaysOverdue), 89)
          : 1;
      const journeyKindFilter =
        cfg?.journeyKind === 'onboarding' || cfg?.journeyKind === 'exit'
          ? cfg.journeyKind
          : null;
      const asOfDate = vietnamDateIso(now);
      const { rows } = await sql<HrJourneySnapshotRow>`
        SELECT
          journey_item_id,
          legal_entity_id,
          journey_kind,
          milestone,
          owner_role,
          due_on,
          days_overdue
        FROM ludy_hr.flow_overdue_journey_candidates_snapshot(
          ${asOfDate}::date,
          ${flowLegalEntityId}::uuid,
          ${minDaysOverdue}::integer,
          ${journeyKindFilter}::text,
          1::integer,
          ${journeyItemId}::uuid,
          NULL::text[],
          NULL::date,
          NULL::uuid
        )
      `.execute(trx);
      const row = rows[0];
      if (!row) return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      if (!entityAllowed(row.legal_entity_id, flowLegalEntityId, actorCtx)) {
        return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      }
      const dueOn = normalizeSqlDateIso(row.due_on);
      if (typeof ref.scalars.dueOn === 'string' && ref.scalars.dueOn !== dueOn) {
        return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      }
      const daysOverdue = Math.max(1, Number(row.days_overdue));
      const bucket = journeyDaysOverdueBucketOf(daysOverdue);
      if (typeof ref.scalars.bucket === 'string' && ref.scalars.bucket !== bucket) {
        return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      }
      values['journey.journeyItemId'] = row.journey_item_id;
      values['journey.legalEntityId'] = row.legal_entity_id;
      values['journey.journeyKind'] = row.journey_kind;
      values['journey.milestone'] = row.milestone;
      values['journey.ownerRole'] = row.owner_role;
      values['journey.daysOverdue'] = daysOverdue;
      values['journey.bucket'] = bucket;
      return { ok: true, values, recordEntityId: row.legal_entity_id, confidential: true };
    }

    case 'hr.overtime.cap_warning': {
      // Strictly owner/admin scoped, confidential, non-PII aggregate counts only.
      if (actorCtx.role !== 'owner' && actorCtx.role !== 'admin') {
        return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      }
      const legalEntityId = ref.ids.legalEntityId ?? ref.recordId;
      if (!legalEntityId) return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      if (!entityAllowed(legalEntityId, flowLegalEntityId, actorCtx)) {
        return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      }
      const asOfDate = vietnamDateIso(now);
      const { rows } = await sql<HrOvertimeCapSnapshotRow>`
        SELECT
          legal_entity_id,
          period_month,
          annual_cap_hours,
          near_monthly_count,
          over_monthly_count,
          near_annual_count,
          over_annual_count,
          over_daily_12h_count,
          bucket
        FROM ludy_hr.flow_overtime_cap_snapshot(
          ${asOfDate}::date,
          ${legalEntityId}::uuid
        )
      `.execute(trx);
      const row = rows[0];
      if (!row) return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      if (!entityAllowed(row.legal_entity_id, flowLegalEntityId, actorCtx)) {
        return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      }
      if (
        typeof ref.scalars.periodMonth === 'string' &&
        ref.scalars.periodMonth !== row.period_month
      ) {
        return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      }
      const nearMonthlyCount = Math.max(0, Number(row.near_monthly_count));
      const overMonthlyCount = Math.max(0, Number(row.over_monthly_count));
      const nearAnnualCount = Math.max(0, Number(row.near_annual_count));
      const overAnnualCount = Math.max(0, Number(row.over_annual_count));
      const overDaily12hCount = Math.max(0, Number(row.over_daily_12h_count));
      const bucket = overtimeCapBucketOfCounts({
        nearMonthlyCount,
        overMonthlyCount,
        nearAnnualCount,
        overAnnualCount,
        overDaily12hCount,
      });
      if (!bucket) return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      if (typeof ref.scalars.bucket === 'string' && ref.scalars.bucket !== bucket) {
        return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      }
      values['overtime.legalEntityId'] = row.legal_entity_id;
      values['overtime.periodMonth'] = row.period_month;
      values['overtime.annualCapHours'] = Number(row.annual_cap_hours) === 300 ? 300 : 200;
      values['overtime.nearMonthlyCount'] = nearMonthlyCount;
      values['overtime.overMonthlyCount'] = overMonthlyCount;
      values['overtime.nearAnnualCount'] = nearAnnualCount;
      values['overtime.overAnnualCount'] = overAnnualCount;
      values['overtime.overDaily12hCount'] = overDaily12hCount;
      values['overtime.bucket'] = bucket;
      return { ok: true, values, recordEntityId: row.legal_entity_id, confidential: true };
    }

    case 'hr.shift.staffing_gap': {
      // Strictly owner/admin scoped, confidential, non-PII aggregate counts only.
      if (actorCtx.role !== 'owner' && actorCtx.role !== 'admin') {
        return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      }
      const legalEntityId = ref.ids.legalEntityId ?? ref.recordId;
      if (!legalEntityId) return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      if (!entityAllowed(legalEntityId, flowLegalEntityId, actorCtx)) {
        return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      }
      const defaultWin = shiftStaffingGapWeekWindow(vietnamDateIso(now));
      const hasRefFrom = typeof ref.scalars.dateFrom === 'string';
      const hasRefTo = typeof ref.scalars.dateTo === 'string';
      if (hasRefFrom !== hasRefTo) {
        return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      }
      const dateFrom = hasRefFrom ? (ref.scalars.dateFrom as string) : defaultWin.dateFrom;
      const dateTo = hasRefTo ? (ref.scalars.dateTo as string) : defaultWin.dateTo;
      if (
        !isValidIsoCalendarDate(dateFrom) ||
        !isValidIsoCalendarDate(dateTo) ||
        dateTo < dateFrom ||
        isoDateDiffDays(dateFrom, dateTo) > 30 ||
        dateFrom !== defaultWin.dateFrom ||
        dateTo !== defaultWin.dateTo
      ) {
        return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      }
      const { rows } = await sql<HrShiftStaffingGapSnapshotRow>`
        SELECT
          legal_entity_id,
          critical_count,
          warn_count,
          total_gaps,
          bucket
        FROM ludy_hr.flow_shift_staffing_gap_snapshot(
          ${dateFrom}::date,
          ${dateTo}::date,
          ${legalEntityId}::uuid
        )
      `.execute(trx);
      const row = rows[0];
      if (!row) return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      if (!entityAllowed(row.legal_entity_id, flowLegalEntityId, actorCtx)) {
        return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      }
      const criticalCount = Math.max(0, Number(row.critical_count));
      const warnCount = Math.max(0, Number(row.warn_count));
      const totalGaps = criticalCount + warnCount;
      const bucket = shiftStaffingGapBucketOfCounts({ criticalCount, warnCount });
      if (!bucket || totalGaps === 0) return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      if (typeof ref.scalars.bucket === 'string' && ref.scalars.bucket !== bucket) {
        return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      }
      values['staffingGap.legalEntityId'] = row.legal_entity_id;
      values['staffingGap.dateFrom'] = dateFrom;
      values['staffingGap.dateTo'] = dateTo;
      values['staffingGap.criticalCount'] = criticalCount;
      values['staffingGap.warnCount'] = warnCount;
      values['staffingGap.totalGaps'] = totalGaps;
      values['staffingGap.bucket'] = bucket;
      return { ok: true, values, recordEntityId: row.legal_entity_id, confidential: true };
    }

    case 'hr.leave.carryover_expiring': {
      // Strictly owner/admin scoped, confidential, non-PII aggregate counts and bucket only.
      if (actorCtx.role !== 'owner' && actorCtx.role !== 'admin') {
        return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      }
      const legalEntityId = ref.ids.legalEntityId ?? ref.recordId;
      if (!legalEntityId) return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      if (!entityAllowed(legalEntityId, flowLegalEntityId, actorCtx)) {
        return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      }
      const horizonDays = resolveLeaveCarryoverHorizonDays(flowRunContext?.triggerConfig);
      const asOfDate = vietnamDateIso(now);
      const toYearFilter =
        typeof ref.scalars.toYear === 'number' &&
        Number.isInteger(ref.scalars.toYear) &&
        ref.scalars.toYear >= 2000 &&
        ref.scalars.toYear <= 2101
          ? ref.scalars.toYear
          : null;
      const { rows } = await sql<HrLeaveCarryoverExpiringSnapshotRow>`
        SELECT
          legal_entity_id,
          to_year,
          expiring_soon_count,
          expired_unprocessed_count,
          total_at_risk_count,
          earliest_expiry_on,
          bucket
        FROM ludy_hr.flow_leave_carryover_expiring_snapshot(
          ${asOfDate}::date,
          ${horizonDays}::integer,
          ${legalEntityId}::uuid,
          ${toYearFilter}::integer
        )
      `.execute(trx);
      const row =
        typeof ref.scalars.bucket === 'string'
          ? rows.find((r) => (r.bucket === 'overdue') === (ref.scalars.bucket === 'overdue'))
          : rows[0];
      if (!row) return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      if (!entityAllowed(row.legal_entity_id, flowLegalEntityId, actorCtx)) {
        return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      }
      const rowToYear = Number(row.to_year);
      if (toYearFilter !== null && rowToYear !== toYearFilter) {
        return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      }
      const expiringSoonCount = Math.max(0, Number(row.expiring_soon_count));
      const expiredUnprocessedCount = Math.max(0, Number(row.expired_unprocessed_count));
      const totalAtRiskCount = expiringSoonCount + expiredUnprocessedCount;
      if (totalAtRiskCount === 0) return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      const earliestExpiryOn = normalizeSqlDateIso(row.earliest_expiry_on);
      const bucket = leaveCarryoverExpiryBucketOfCounts({
        asOfDate,
        earliestExpiryOn,
        expiredUnprocessedCount,
        expiringSoonCount,
      });
      if (!bucket) return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      if (typeof ref.scalars.bucket === 'string' && ref.scalars.bucket !== bucket) {
        return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      }
      values['leaveCarryover.legalEntityId'] = row.legal_entity_id;
      values['leaveCarryover.toYear'] = rowToYear;
      values['leaveCarryover.expiringSoonCount'] = expiringSoonCount;
      values['leaveCarryover.expiredUnprocessedCount'] = expiredUnprocessedCount;
      values['leaveCarryover.totalAtRiskCount'] = totalAtRiskCount;
      values['leaveCarryover.earliestExpiryOn'] = earliestExpiryOn;
      values['leaveCarryover.bucket'] = bucket;
      return { ok: true, values, recordEntityId: row.legal_entity_id, confidential: true };
    }

    case 'hr.compliance_doc.expiring_soon': {
      // Strictly owner/admin scoped, confidential, non-PII aggregate counts and bucket only.
      if (actorCtx.role !== 'owner' && actorCtx.role !== 'admin') {
        return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      }
      const legalEntityId = ref.ids.legalEntityId ?? ref.recordId;
      if (!legalEntityId) return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      if (!entityAllowed(legalEntityId, flowLegalEntityId, actorCtx)) {
        return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      }
      const horizonDays = resolveComplianceDocHorizonDays(flowRunContext?.triggerConfig);
      const asOfDate = await resolveComplianceDocOrgDate(trx, orgId, now);
      const { rows } = await sql<HrComplianceDocExpiringSnapshotRow>`
        SELECT
          legal_entity_id,
          expired_cert_count,
          expiring_cert_count,
          expired_doc_count,
          expiring_doc_count,
          missing_mandatory_doc_count,
          bucket
        FROM ludy_hr.flow_compliance_doc_expiring_snapshot(
          ${asOfDate}::date,
          ${horizonDays}::integer,
          ${legalEntityId}::uuid
        )
      `.execute(trx);
      const row = rows[0];
      if (!row) return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      if (!entityAllowed(row.legal_entity_id, flowLegalEntityId, actorCtx)) {
        return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      }
      const expiredCertCount = Math.max(0, Number(row.expired_cert_count));
      const expiringCertCount = Math.max(0, Number(row.expiring_cert_count));
      const expiredDocCount = Math.max(0, Number(row.expired_doc_count));
      const expiringDocCount = Math.max(0, Number(row.expiring_doc_count));
      const missingMandatoryDocCount = Math.max(0, Number(row.missing_mandatory_doc_count));
      const bucket = complianceDocExpiryBucketOfCounts({
        expiredCertCount,
        expiringCertCount,
        expiredDocCount,
        expiringDocCount,
        missingMandatoryDocCount,
      });
      // Expected transient drift: if a compliance document is renewed or replaced between sweep
      // and dispatch, bucket or count checks fail closed with RECORD_UNREADABLE so stale counts
      // are skipped and the next scheduled sweep emits the refreshed snapshot.
      if (!bucket) return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      if (typeof ref.scalars.bucket === 'string' && ref.scalars.bucket !== bucket) {
        return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      }
      const scalarMatches = (key: string, expected: number): boolean =>
        typeof ref.scalars[key] !== 'number' || ref.scalars[key] === expected;
      if (
        !scalarMatches('expiredCertCount', expiredCertCount) ||
        !scalarMatches('expiringCertCount', expiringCertCount) ||
        !scalarMatches('expiredDocCount', expiredDocCount) ||
        !scalarMatches('expiringDocCount', expiringDocCount) ||
        !scalarMatches('missingMandatoryDocCount', missingMandatoryDocCount)
      ) {
        return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      }
      values['complianceDoc.legalEntityId'] = row.legal_entity_id;
      values['complianceDoc.expiredCertCount'] = expiredCertCount;
      values['complianceDoc.expiringCertCount'] = expiringCertCount;
      values['complianceDoc.expiredDocCount'] = expiredDocCount;
      values['complianceDoc.expiringDocCount'] = expiringDocCount;
      values['complianceDoc.missingMandatoryDocCount'] = missingMandatoryDocCount;
      values['complianceDoc.bucket'] = bucket;
      return { ok: true, values, recordEntityId: row.legal_entity_id, confidential: true };
    }

    case 'kernel.conversation.inbound_recorded': {
      const convId = ref.ids.conversationId ?? ref.recordId;
      if (!convId) return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      const conv = await trx
        .selectFrom('ludy_kernel.conversation')
        .select(['id', 'kind', 'channel_connection_id', 'assignee_user_id', 'party_id', 'last_seq'])
        .where('org_id', '=', orgId)
        .where('id', '=', convId)
        .executeTakeFirst();
      if (!conv) return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      const canRead = await actorCanAccessConversation(trx, orgId, actorCtx, conv, false);
      if (!canRead) return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      const channel = await trx
        .selectFrom('ludy_kernel.channel_connection')
        .select(['provider'])
        .where('org_id', '=', orgId)
        .where('id', '=', conv.channel_connection_id)
        .executeTakeFirst();
      const party = conv.party_id
        ? await trx
            .selectFrom('ludy_kernel.party')
            .select(['id', 'kind'])
            .where('org_id', '=', orgId)
            .where('id', '=', conv.party_id)
            .executeTakeFirst()
        : undefined;
      let isFirstMessage = conv.last_seq <= 1;
      let messageSeq: number | null = null;
      if (ref.ids.messageId) {
        const msg = await trx
          .selectFrom('ludy_kernel.conversation_message')
          .select(['seq'])
          .where('org_id', '=', orgId)
          .where('conversation_id', '=', conv.id)
          .where('id', '=', ref.ids.messageId)
          .executeTakeFirst();
        if (msg) {
          isFirstMessage = msg.seq <= 1;
          messageSeq = msg.seq;
        }
      }
      values['conversation.id'] = conv.id;
      values['conversation.kind'] = conv.kind;
      values['conversation.provider'] = channel?.provider ?? ref.scalars.provider ?? null;
      values['conversation.isUnassigned'] = conv.assignee_user_id === null;
      values['conversation.isFirstMessage'] = isFirstMessage;
      if (messageSeq !== null) {
        values['conversation.messageSeq'] = messageSeq;
      }
      if (party) {
        values['party.id'] = party.id;
        values['party.kind'] = party.kind;
      }
      return { ok: true, values, recordEntityId: null, confidential: false };
    }

    case 'social.variant.outperforming': {
      const variantId = ref.ids.variantId ?? ref.recordId;
      if (!variantId) return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      const variant = await trx
        .selectFrom('ludy_social.post_variant')
        .select(['id', 'provider', 'post_id'])
        .where('org_id', '=', orgId)
        .where('id', '=', variantId)
        .executeTakeFirst();
      if (!variant) return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      values['variant.id'] = variant.id;
      values['variant.provider'] = variant.provider;
      values['variant.postId'] = variant.post_id;
      if (ref.scalars.ratio !== null && ref.scalars.ratio !== undefined) {
        values['variant.ratio'] = ref.scalars.ratio;
      }
      return { ok: true, values, recordEntityId: null, confidential: false };
    }

    case 'schedule.cron': {
      if (ref.scalars.weekday !== null && ref.scalars.weekday !== undefined) {
        values['schedule.weekday'] = ref.scalars.weekday;
      }
      if (ref.scalars.dayOfMonth !== null && ref.scalars.dayOfMonth !== undefined) {
        values['schedule.dayOfMonth'] = ref.scalars.dayOfMonth;
      }
      if (ref.scalars.hour !== null && ref.scalars.hour !== undefined) {
        values['schedule.hour'] = ref.scalars.hour;
      }
      return { ok: true, values, recordEntityId: null, confidential: false };
    }
  }
}

function stringReferencesTriggerOrDerived(
  raw: unknown,
  triggerDerivedSteps: ReadonlySet<string>,
): boolean {
  if (typeof raw !== 'string') return false;
  if (/\{\{\s*trigger\./.test(raw)) return true;
  if (triggerDerivedSteps.size === 0) return false;
  for (const match of raw.matchAll(/\{\{\s*steps\.([a-zA-Z0-9_-]+)\./g)) {
    const refId = match[1];
    if (refId && triggerDerivedSteps.has(refId)) return true;
  }
  return false;
}

function valueReferencesTriggerOrDerived(
  raw: unknown,
  triggerDerivedSteps: ReadonlySet<string>,
): boolean {
  if (typeof raw === 'string') return stringReferencesTriggerOrDerived(raw, triggerDerivedSteps);
  if (Array.isArray(raw)) {
    return raw.some((item) => valueReferencesTriggerOrDerived(item, triggerDerivedSteps));
  }
  if (raw && typeof raw === 'object') {
    return Object.values(raw as Record<string, unknown>).some((v) =>
      valueReferencesTriggerOrDerived(v, triggerDerivedSteps),
    );
  }
  return false;
}

function computeTriggerDerivedStepIds(
  steps: readonly FlowStep[],
  upToExclusiveIndex: number,
  priorStepModes: ReadonlyMap<string, string>,
  treatAiFallbackAsDerived = false,
): Set<string> {
  const derived = new Set<string>();
  const limit = Math.min(upToExclusiveIndex, steps.length);
  for (let i = 0; i < limit; i += 1) {
    const s = steps[i]!;
    if (
      priorStepModes.get(s.id) === 'ai_executed' ||
      (treatAiFallbackAsDerived && priorStepModes.get(s.id) === 'ai_fallback') ||
      valueReferencesTriggerOrDerived(s.config, derived)
    ) {
      derived.add(s.id);
    }
  }
  return derived;
}

// --- Template resolution helper ---

function resolveStepString(
  raw: unknown,
  snapshot: FlowSnapshotContext,
  taintedSteps: ReadonlySet<string>,
  maxLength: number,
): { value: string; tainted: boolean } {
  const input = typeof raw === 'string' ? raw : '';
  const result = interpolateFlowTemplate(input, snapshot, taintedSteps, maxLength);
  return { value: result.text, tainted: result.usedTainted };
}

function resolveStepPayloadTemplates(
  raw: Record<string, unknown>,
  snapshot: FlowSnapshotContext,
  taintedSteps: ReadonlySet<string>,
): { payload: Record<string, unknown>; tainted: boolean } {
  let tainted = false;
  const resolveVal = (v: unknown): unknown => {
    if (typeof v === 'string') {
      const res = interpolateFlowTemplate(v, snapshot, taintedSteps, 2000);
      if (res.usedTainted) tainted = true;
      return res.text;
    }
    if (Array.isArray(v)) {
      return v.map(resolveVal);
    }
    if (v && typeof v === 'object') {
      const out: Record<string, unknown> = {};
      for (const [k, child] of Object.entries(v as Record<string, unknown>)) {
        if (k === '__proto__' || k === 'prototype' || Object.hasOwn(Object.prototype, k)) continue;
        out[k] = resolveVal(child);
      }
      return out;
    }
    return v;
  };
  const payload = resolveVal(raw) as Record<string, unknown>;
  return { payload, tainted };
}

function truncateUtf8Bytes(value: string, maxBytes: number): string {
  if (Buffer.byteLength(value, 'utf8') <= maxBytes) return value;
  let bytes = 0;
  let end = 0;
  for (const ch of value) {
    const chBytes = Buffer.byteLength(ch, 'utf8');
    if (bytes + chBytes > maxBytes) break;
    bytes += chBytes;
    end += ch.length;
  }
  return value.slice(0, end);
}

function redactSummary(
  summary: Record<string, unknown>,
  confidential: boolean,
): Record<string, unknown> {
  if (!confidential) return summary;
  return { redacted: true };
}

export function serializeStepSummary(
  summary: Record<string, unknown>,
  confidential: boolean,
  maxBytes: number = FLOW_LIMITS.MAX_STEP_SUMMARY_BYTES,
): string {
  const redacted = redactSummary(summary, confidential);
  if (pgJsonbByteLength(redacted) <= maxBytes) {
    return JSON.stringify(redacted);
  }

  // Trim string fields progressively (including one-level nested objects such as ai.extract's
  // `extracted` map) so downstream {{steps.<id>.extracted.<field>}} references stay intact
  // inside the PostgreSQL jsonb::text octet_length CHECK budget (#13649).
  for (const perStringCap of [3840, 3584, 3072, 2048, 1536, 1024, 512, 256, 128, 64]) {
    const trimmed: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(redacted)) {
      if (typeof v === 'string') {
        trimmed[k] = truncateUtf8Bytes(v, perStringCap);
      } else if (
        v !== null &&
        typeof v === 'object' &&
        !Array.isArray(v) &&
        typeof (v as { toJSON?: unknown }).toJSON !== 'function'
      ) {
        const nested: Record<string, unknown> = {};
        for (const [nk, nv] of Object.entries(v as Record<string, unknown>)) {
          nested[nk] = typeof nv === 'string' ? truncateUtf8Bytes(nv, perStringCap) : nv;
        }
        trimmed[k] = nested;
      } else {
        trimmed[k] = v;
      }
    }
    trimmed.truncated = true;
    if (pgJsonbByteLength(trimmed) <= maxBytes) {
      return JSON.stringify(trimmed);
    }
  }

  const fallbackKeys: string[] = [];
  for (const key of Object.keys(redacted).slice(0, 16)) {
    const truncatedKey = truncateUtf8Bytes(key, 64);
    const candidateKeys = [...fallbackKeys, truncatedKey];
    if (pgJsonbByteLength({ truncated: true, keys: candidateKeys }) > maxBytes) {
      break;
    }
    fallbackKeys.push(truncatedKey);
  }
  const fallback =
    fallbackKeys.length > 0
      ? { truncated: true, keys: fallbackKeys }
      : { truncated: true };
  if (pgJsonbByteLength(fallback) <= maxBytes) {
    return JSON.stringify(fallback);
  }
  return '{}';
}

// --- CRUD Commands ---

export const flowCreate = defineCommand({
  name: 'kernel.flow.create',
  input: zFlowCreateInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: ADMIN_ROLES,
  handler: async (ctx, input): Promise<FlowView> => {
    if (ctx.actor.type !== 'user') {
      throw new DomainError('FORBIDDEN', 403, 'Only an owner or admin may create a flow');
    }
    const triggerConfig = input.triggerConfig ?? {};
    const triggerConfigError = validateFlowTriggerConfig(input.triggerEvent, triggerConfig);
    if (triggerConfigError) {
      throw new DomainError('VALIDATION', 422, triggerConfigError);
    }
    const conditions: FlowConditions = input.conditions ?? { combinator: 'and', rules: [] };
    validateConditionFields(input.triggerEvent, conditions);
    validateStepConditions(input.triggerEvent, input.steps);
    const derived = computeFlowDerivedMeta(input.triggerEvent, input.steps);
    const legalEntityId = input.legalEntityId ?? null;
    if (legalEntityId) {
      await assertLegalEntityExistsAndAccessible(ctx.trx, ctx.orgId, legalEntityId);
    }
    if (input.templateKey) {
      await assertTemplateNotAlreadyInstalled(ctx.trx, ctx.orgId, input.templateKey);
    }
    const inserted = await ctx.trx
      .insertInto('ludy_kernel.automation_flow')
      .values({
        org_id: ctx.orgId,
        name: input.name,
        description: input.description ?? null,
        template_key: input.templateKey ?? null,
        status: 'draft',
        trigger_type: input.triggerType,
        trigger_event: input.triggerEvent,
        trigger_config: JSON.stringify(triggerConfig),
        conditions: JSON.stringify(conditions),
        steps: JSON.stringify(input.steps),
        required_modules: derived.requiredModules,
        max_risk: derived.maxRisk,
        legal_entity_id: legalEntityId,
        created_by: ctx.actor.userId,
        updated_by: ctx.actor.userId,
        logic_author_ids: [ctx.actor.userId],
      })
      .returningAll()
      .executeTakeFirstOrThrow();

    ctx.audit({
      flow_id: inserted.id,
      trigger_event: inserted.trigger_event,
      max_risk: inserted.max_risk,
      required_modules: inserted.required_modules,
    });
    await ctx.activity('kernel.automation_flow', inserted.id, 'flow.created', 'Created automation flow');
    return mapFlowRow(inserted);
  },
});

export const flowUpdate = defineCommand({
  name: 'kernel.flow.update',
  input: zFlowUpdateInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: ADMIN_ROLES,
  target: (input) => ({ type: 'kernel.automation_flow', id: input.flowId }),
  handler: async (ctx, input): Promise<FlowView> => {
    if (ctx.actor.type !== 'user') {
      throw new DomainError('FORBIDDEN', 403, 'Only an owner or admin may update a flow');
    }
    const current = await ctx.trx
      .selectFrom('ludy_kernel.automation_flow')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.flowId)
      .forUpdate()
      .executeTakeFirst();
    if (!current) {
      throw new DomainError('NOT_FOUND', 404, 'Flow not found');
    }
    if (current.status === 'archived') {
      throw new DomainError('FLOW_ARCHIVED', 409, 'Archived flows cannot be edited');
    }

    const triggerType = (input.triggerType ?? current.trigger_type) as FlowTriggerType;
    const triggerEvent = (input.triggerEvent ?? current.trigger_event) as FlowTriggerEvent;
    const isSchedule = (FLOW_SCHEDULE_TRIGGER_EVENTS as readonly string[]).includes(triggerEvent);
    if (triggerType === 'schedule' && !isSchedule) {
      throw new DomainError('VALIDATION', 422, 'Schedule flow requires a schedule trigger event');
    }
    if (triggerType === 'event' && isSchedule) {
      throw new DomainError('VALIDATION', 422, 'Event flow requires an event trigger');
    }

    const triggerEventChanged = triggerEvent !== current.trigger_event;
    // Never carry over the previous trigger event's stale trigger_config when triggerEvent changes.
    const nextTriggerConfig =
      input.triggerConfig !== undefined
        ? input.triggerConfig
        : triggerEventChanged
          ? {}
          : asRecord(current.trigger_config);
    if (
      triggerEventChanged ||
      input.triggerType !== undefined ||
      input.triggerConfig !== undefined ||
      current.status === 'enabled'
    ) {
      const triggerConfigError = validateFlowTriggerConfig(triggerEvent, nextTriggerConfig);
      if (triggerConfigError) {
        throw new DomainError('VALIDATION', 422, triggerConfigError);
      }
    }

    const conditions =
      input.conditions ??
      (zFlowConditions.safeParse(current.conditions).success
        ? (zFlowConditions.parse(current.conditions) as FlowConditions)
        : { combinator: 'and' as const, rules: [] });
    validateConditionFields(triggerEvent, conditions);

    const steps = input.steps ?? zFlowSteps.parse(current.steps);
    validateStepConditions(triggerEvent, steps);
    const derived = computeFlowDerivedMeta(triggerEvent, steps);

    const legalEntityId =
      input.legalEntityId !== undefined ? input.legalEntityId : current.legal_entity_id;
    if (legalEntityId) {
      await assertLegalEntityExistsAndAccessible(ctx.trx, ctx.orgId, legalEntityId);
    }

    const logicChanged =
      input.triggerType !== undefined ||
      input.triggerEvent !== undefined ||
      input.triggerConfig !== undefined ||
      input.conditions !== undefined ||
      input.steps !== undefined ||
      input.legalEntityId !== undefined;
    const mustPauseForReenable =
      current.status === 'enabled' &&
      logicChanged &&
      current.enabled_by !== ctx.actor.userId;

    if (current.status === 'enabled' && !mustPauseForReenable) {
      const missingTargets = findMissingFlowStepTargets(steps);
      if (missingTargets.length > 0) {
        throw new DomainError(
          'FLOW_TARGETS_INCOMPLETE',
          422,
          'Every flow step must have its required destination configured while the flow is enabled',
          { missingTargets },
        );
      }
    }

    if (
      current.status === 'enabled' &&
      !mustPauseForReenable &&
      triggerType === 'schedule' &&
      current.trigger_type !== 'schedule'
    ) {
      await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('automation_flow_enable:' || ${ctx.orgId}::text))`.execute(
        ctx.trx,
      );
      const schedCount = await ctx.trx
        .selectFrom('ludy_kernel.automation_flow')
        .select(sql<number>`count(*)::int`.as('n'))
        .where('org_id', '=', ctx.orgId)
        .where('status', '=', 'enabled')
        .where('trigger_type', '=', 'schedule')
        .where('id', '!=', current.id)
        .executeTakeFirst();
      if ((schedCount?.n ?? 0) >= FLOW_LIMITS.MAX_SCHEDULED_FLOWS_PER_ORG) {
        throw new DomainError(
          'FLOW_LIMIT_REACHED',
          422,
          `At most ${FLOW_LIMITS.MAX_SCHEDULED_FLOWS_PER_ORG} scheduled flows may be enabled per organization`,
        );
      }
    }

    const nextVersion = current.version + 1;
    const nextLogicAuthorIds = logicChanged
      ? Array.from(
          new Set([
            ...(current.logic_author_ids ?? []),
            current.created_by,
            current.updated_by,
            ctx.actor.userId,
          ]),
        )
      : current.logic_author_ids;
    const updated = await ctx.trx
      .updateTable('ludy_kernel.automation_flow')
      .set({
        name: input.name ?? current.name,
        description: input.description !== undefined ? input.description : current.description,
        trigger_type: triggerType,
        trigger_event: triggerEvent,
        trigger_config: JSON.stringify(nextTriggerConfig),
        conditions: JSON.stringify(conditions),
        steps: JSON.stringify(steps),
        required_modules: derived.requiredModules,
        max_risk: derived.maxRisk,
        legal_entity_id: legalEntityId,
        version: nextVersion,
        // Preserve cumulative logic authors across partial logic and metadata-only edits so P10 four-eyes attribution cannot be cleared.
        updated_by: logicChanged ? ctx.actor.userId : current.updated_by,
        logic_author_ids: nextLogicAuthorIds,
        updated_at: ctx.now,
        ...(mustPauseForReenable
          ? {
              status: 'paused',
              paused_reason: 'edited_requires_reenable',
              enabled_by: null,
              enabled_at: null,
            }
          : {}),
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', current.id)
      .returningAll()
      .executeTakeFirstOrThrow();

    ctx.audit({ flow_id: updated.id, version: nextVersion, max_risk: updated.max_risk });
    await ctx.activity('kernel.automation_flow', updated.id, 'flow.updated', 'Updated automation flow');
    return mapFlowRow(updated);
  },
});

export const flowEnable = defineCommand({
  name: 'kernel.flow.enable',
  input: zFlowIdInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: ADMIN_ROLES,
  target: (input) => ({ type: 'kernel.automation_flow', id: input.flowId }),
  handler: async (ctx, input): Promise<FlowView> => {
    if (ctx.actor.type !== 'user') {
      throw new DomainError('FORBIDDEN', 403, 'Only an owner or admin may enable a flow');
    }
    const current = await ctx.trx
      .selectFrom('ludy_kernel.automation_flow')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.flowId)
      .forUpdate()
      .executeTakeFirst();
    if (!current) {
      throw new DomainError('NOT_FOUND', 404, 'Flow not found');
    }
    if (current.status === 'archived') {
      throw new DomainError('FLOW_ARCHIVED', 409, 'Archived flows cannot be enabled');
    }
    if (current.legal_entity_id) {
      await assertLegalEntityExistsAndAccessible(ctx.trx, ctx.orgId, current.legal_entity_id);
    }

    const triggerConfigError = validateFlowTriggerConfig(
      current.trigger_event as FlowTriggerEvent,
      asRecord(current.trigger_config),
    );
    if (triggerConfigError) {
      throw new DomainError('VALIDATION', 422, triggerConfigError);
    }

    const parsedSteps = zFlowSteps.safeParse(current.steps);
    if (!parsedSteps.success) {
      throw new DomainError('VALIDATION', 422, 'Flow steps configuration is invalid');
    }
    const missingTargets = findMissingFlowStepTargets(parsedSteps.data);
    if (missingTargets.length > 0) {
      throw new DomainError(
        'FLOW_TARGETS_INCOMPLETE',
        422,
        'Every flow step must have its required destination configured before enabling',
        { missingTargets },
      );
    }

    await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('automation_flow_enable:' || ${ctx.orgId}::text))`.execute(
      ctx.trx,
    );
    const enabledCounts = await ctx.trx
      .selectFrom('ludy_kernel.automation_flow')
      .select([
        sql<number>`count(*)::int`.as('total'),
        sql<number>`count(*) FILTER (WHERE trigger_type = 'schedule')::int`.as('scheduled'),
      ])
      .where('org_id', '=', ctx.orgId)
      .where('status', '=', 'enabled')
      .where('id', '!=', current.id)
      .executeTakeFirst();

    if ((enabledCounts?.total ?? 0) >= FLOW_LIMITS.MAX_ENABLED_FLOWS_PER_ORG) {
      throw new DomainError(
        'FLOW_LIMIT_REACHED',
        422,
        `At most ${FLOW_LIMITS.MAX_ENABLED_FLOWS_PER_ORG} flows may be enabled per organization`,
      );
    }
    if (
      current.trigger_type === 'schedule' &&
      (enabledCounts?.scheduled ?? 0) >= FLOW_LIMITS.MAX_SCHEDULED_FLOWS_PER_ORG
    ) {
      throw new DomainError(
        'FLOW_LIMIT_REACHED',
        422,
        `At most ${FLOW_LIMITS.MAX_SCHEDULED_FLOWS_PER_ORG} scheduled flows may be enabled per organization`,
      );
    }

    const updated = await ctx.trx
      .updateTable('ludy_kernel.automation_flow')
      .set({
        status: 'enabled',
        enabled_by: ctx.actor.userId,
        enabled_at: ctx.now,
        paused_reason: null,
        consecutive_fails: 0,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', current.id)
      .returningAll()
      .executeTakeFirstOrThrow();

    ctx.audit({ flow_id: updated.id, enabled_by: ctx.actor.userId });
    await ctx.activity('kernel.automation_flow', updated.id, 'flow.enabled', 'Enabled automation flow');
    return mapFlowRow(updated);
  },
});

export const flowPause = defineCommand({
  name: 'kernel.flow.pause',
  input: zFlowPauseInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: ADMIN_ROLES,
  target: (input) => ({ type: 'kernel.automation_flow', id: input.flowId }),
  handler: async (ctx, input): Promise<FlowView> => {
    if (ctx.actor.type !== 'user') {
      throw new DomainError('FORBIDDEN', 403, 'Only an owner or admin may pause a flow');
    }
    const current = await ctx.trx
      .selectFrom('ludy_kernel.automation_flow')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.flowId)
      .forUpdate()
      .executeTakeFirst();
    if (!current) {
      throw new DomainError('NOT_FOUND', 404, 'Flow not found');
    }
    if (current.status === 'archived') {
      throw new DomainError('FLOW_ARCHIVED', 409, 'Archived flows cannot be paused');
    }
    const reason = input.reason ?? 'manual';
    const updated = await ctx.trx
      .updateTable('ludy_kernel.automation_flow')
      .set({
        status: 'paused',
        paused_reason: reason,
        updated_by: ctx.actor.userId,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', current.id)
      .returningAll()
      .executeTakeFirstOrThrow();

    ctx.audit({ flow_id: updated.id });
    await ctx.activity('kernel.automation_flow', updated.id, 'flow.paused', 'Paused automation flow');
    return mapFlowRow(updated);
  },
});

export const flowArchive = defineCommand({
  name: 'kernel.flow.archive',
  input: zFlowIdInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: ADMIN_ROLES,
  target: (input) => ({ type: 'kernel.automation_flow', id: input.flowId }),
  handler: async (ctx, input): Promise<FlowView> => {
    if (ctx.actor.type !== 'user') {
      throw new DomainError('FORBIDDEN', 403, 'Only an owner or admin may archive a flow');
    }
    const current = await ctx.trx
      .selectFrom('ludy_kernel.automation_flow')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.flowId)
      .forUpdate()
      .executeTakeFirst();
    if (!current) {
      throw new DomainError('NOT_FOUND', 404, 'Flow not found');
    }
    const updated = await ctx.trx
      .updateTable('ludy_kernel.automation_flow')
      .set({
        status: 'archived',
        paused_reason: null,
        updated_by: ctx.actor.userId,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', current.id)
      .returningAll()
      .executeTakeFirstOrThrow();

    ctx.audit({ flow_id: updated.id });
    await ctx.activity('kernel.automation_flow', updated.id, 'flow.archived', 'Archived automation flow');
    return mapFlowRow(updated);
  },
});

// --- Execution Engine (kernel.flow.dispatch) ---

export interface FlowPendingAiStep {
  readonly runId: string;
  readonly flowId: string;
  readonly stepIndex: number;
  readonly stepId: string;
  readonly actionType: FlowAiAction;
  readonly idempotencyKey: string;
  readonly triggerEventId: string;
  readonly triggerEventType: FlowTriggerEvent;
  readonly rawPayload: Record<string, unknown>;
  readonly triggerActorUserId: string | null;
}

export interface FlowDispatchResult {
  readonly runId: string | null;
  readonly status: FlowRunStatus;
  readonly reasonCode: string | null;
  readonly deduplicated: boolean;
  readonly stepsExecuted: number;
  readonly proposalsEnqueued: string[];
  readonly pendingAiStep?: FlowPendingAiStep;
  readonly deferredConcurrency?: boolean;
}

type FlowRateCap = 'flow_hour' | 'flow_day' | 'org_hour' | 'org_day' | 'org_active';
type FlowRateCapCheck =
  | { readonly ok: true }
  | { readonly ok: false; readonly kind: 'quota'; readonly cap: 'flow_hour' | 'flow_day' | 'org_hour' | 'org_day' }
  | { readonly ok: false; readonly kind: 'concurrency'; readonly cap: 'org_active' };

async function autoPauseAndAlert(
  ctx: CommandContext,
  flowId: string,
  runId: string,
  reason: 'actor_permission_lost' | 'consecutive_failures',
): Promise<void> {
  await ctx.trx
    .updateTable('ludy_kernel.automation_flow')
    .set({
      status: 'paused',
      paused_reason: reason,
      updated_at: ctx.now,
    })
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', flowId)
    .execute();
  const recipients = await ownersAndAdmins(ctx);
  if (recipients.length > 0) {
    await notifyMembers(ctx, {
      kind: 'kernel.flow_paused',
      users: recipients,
      key: `flow_paused:${flowId}:${reason}:${runId}`,
      subject: { type: 'kernel.automation_flow', id: flowId },
      detail: { reason },
      required: true,
    });
  }
}

async function alertFlowRateLimited(
  ctx: CommandContext,
  flowId: string,
  legalEntityId: string | null,
  cap: FlowRateCap,
): Promise<void> {
  const recipients = await ownersAndAdmins(ctx);
  if (recipients.length === 0) return;
  await notifyMembers(ctx, {
    kind: 'kernel.flow_rate_limited',
    users: recipients,
    key: `flow_rate_limited:${flowId}:${vietnamDateIso(ctx.now)}`,
    subject: { type: 'kernel.automation_flow', id: flowId },
    legalEntityId,
    detail: { cap },
    required: true,
  });
}

async function resolveLineage(
  trx: Transaction<Database>,
  orgId: string,
  flowId: string,
  triggerEventId: string,
): Promise<{
  causationRootEventId: string;
  causationParentRunId: string | null;
  recursionDepth: number;
  loopBlock: 'LOOP_SELF_BLOCKED' | 'LOOP_DEPTH_EXCEEDED' | null;
}> {
  const emitted = await trx
    .selectFrom('ludy_kernel.automation_flow_emitted_event')
    .select(['run_id'])
    .where('org_id', '=', orgId)
    .where('event_id', '=', triggerEventId)
    .executeTakeFirst();
  if (!emitted) {
    return {
      causationRootEventId: triggerEventId,
      causationParentRunId: null,
      recursionDepth: 0,
      loopBlock: null,
    };
  }
  const { rows: ancestors } = await sql<{
    id: string;
    flow_id: string;
    causation_root_event_id: string;
    recursion_depth: number;
    hop: number;
  }>`
    WITH RECURSIVE chain AS (
      SELECT r.id, r.flow_id, r.causation_root_event_id, r.causation_parent_run_id, r.recursion_depth, 0 AS hop
      FROM ludy_kernel.automation_flow_run r
      WHERE r.org_id = ${orgId}::uuid AND r.id = ${emitted.run_id}::uuid
      UNION ALL
      SELECT p.id, p.flow_id, p.causation_root_event_id, p.causation_parent_run_id, p.recursion_depth, c.hop + 1
      FROM ludy_kernel.automation_flow_run p
      JOIN chain c ON p.org_id = ${orgId}::uuid AND p.id = c.causation_parent_run_id
      WHERE c.hop < 10
    )
    SELECT id, flow_id, causation_root_event_id, recursion_depth, hop
    FROM chain
    ORDER BY hop ASC`.execute(trx);

  const parent = ancestors[0];
  if (!parent) {
    return {
      causationRootEventId: triggerEventId,
      causationParentRunId: null,
      recursionDepth: 0,
      loopBlock: null,
    };
  }
  const nextDepth = parent.recursion_depth + 1;
  const selfLoop = ancestors.some((a) => a.flow_id === flowId);
  if (selfLoop) {
    return {
      causationRootEventId: parent.causation_root_event_id,
      causationParentRunId: parent.id,
      recursionDepth: nextDepth,
      loopBlock: 'LOOP_SELF_BLOCKED',
    };
  }
  if (nextDepth > FLOW_LIMITS.MAX_RECURSION_DEPTH) {
    return {
      causationRootEventId: parent.causation_root_event_id,
      causationParentRunId: parent.id,
      recursionDepth: nextDepth,
      loopBlock: 'LOOP_DEPTH_EXCEEDED',
    };
  }
  return {
    causationRootEventId: parent.causation_root_event_id,
    causationParentRunId: parent.id,
    recursionDepth: nextDepth,
    loopBlock: null,
  };
}

async function checkRateCaps(
  trx: Transaction<Database>,
  orgId: string,
  flowId: string,
  now: Date,
): Promise<FlowRateCapCheck> {
  const oneHourAgo = new Date(now.getTime() - 3_600_000);
  const oneDayAgo = new Date(now.getTime() - 86_400_000);
  const { rows } = await sql<{
    flow_hour: number;
    flow_day: number;
    org_hour: number;
    org_day: number;
    org_active: number;
  }>`
    SELECT
      count(*) FILTER (
        WHERE flow_id = ${flowId}::uuid
          AND started_at >= ${oneHourAgo}::timestamptz
          AND (reason_code IS NULL OR reason_code NOT IN ('RATE_LIMITED', 'CONDITIONS_NOT_MET'))
      )::int AS flow_hour,
      count(*) FILTER (
        WHERE flow_id = ${flowId}::uuid
          AND started_at >= ${oneDayAgo}::timestamptz
          AND (reason_code IS NULL OR reason_code NOT IN ('RATE_LIMITED', 'CONDITIONS_NOT_MET'))
      )::int AS flow_day,
      count(*) FILTER (
        WHERE started_at >= ${oneHourAgo}::timestamptz
          AND (reason_code IS NULL OR reason_code NOT IN ('RATE_LIMITED', 'CONDITIONS_NOT_MET'))
      )::int AS org_hour,
      count(*) FILTER (
        WHERE started_at >= ${oneDayAgo}::timestamptz
          AND (reason_code IS NULL OR reason_code NOT IN ('RATE_LIMITED', 'CONDITIONS_NOT_MET'))
      )::int AS org_day,
      count(*) FILTER (
        WHERE status IN ('queued', 'running', 'waiting_ai')
          AND lease_expires_at > ${now}::timestamptz
      )::int AS org_active
    FROM ludy_kernel.automation_flow_run
    WHERE org_id = ${orgId}::uuid
      AND started_at >= ${oneDayAgo}::timestamptz`.execute(trx);
  const c = rows[0];
  if (!c) return { ok: true };
  // Evaluate hourly and daily quota caps BEFORE concurrency so quota-exhausted flows
  // fail closed immediately instead of entering deferral loops (#13610).
  if (c.flow_hour >= FLOW_LIMITS.MAX_RUNS_PER_FLOW_HOUR) return { ok: false, kind: 'quota', cap: 'flow_hour' };
  if (c.flow_day >= FLOW_LIMITS.MAX_RUNS_PER_FLOW_DAY) return { ok: false, kind: 'quota', cap: 'flow_day' };
  if (c.org_hour >= FLOW_LIMITS.MAX_RUNS_PER_ORG_HOUR) return { ok: false, kind: 'quota', cap: 'org_hour' };
  if (c.org_day >= FLOW_LIMITS.MAX_RUNS_PER_ORG_DAY) return { ok: false, kind: 'quota', cap: 'org_day' };
  if (c.org_active >= FLOW_LIMITS.MAX_CONCURRENT_ACTIVE_RUNS_PER_ORG) {
    return { ok: false, kind: 'concurrency', cap: 'org_active' };
  }
  return { ok: true };
}

export const flowDispatch = defineCommand({
  name: 'kernel.flow.dispatch',
  input: zFlowDispatchInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  target: (input) => ({ type: 'kernel.automation_flow', id: input.flowId }),
  handler: async (ctx, input): Promise<FlowDispatchResult> => {
    if (ctx.actor.type !== 'system') {
      throw new DomainError('FORBIDDEN', 403, 'Only the system actor may dispatch flows');
    }

    const initialFlow = await ctx.trx
      .selectFrom('ludy_kernel.automation_flow')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.flowId)
      .executeTakeFirst();

    if (
      !initialFlow ||
      initialFlow.status !== 'enabled' ||
      initialFlow.trigger_event !== input.triggerEventType
    ) {
      let finalizedRunId: string | null = null;
      if (initialFlow) {
        const finalizeKey = input.idempotencyKey ?? `event:${input.triggerEventId}`;
        const finalized = await ctx.trx
          .updateTable('ludy_kernel.automation_flow_run')
          .set({
            status: 'skipped',
            reason_code: 'FLOW_NOT_ENABLED',
            lease_expires_at: null,
            updated_at: ctx.now,
            finished_at: ctx.now,
          })
          .where('org_id', '=', ctx.orgId)
          .where('flow_id', '=', initialFlow.id)
          .where('idempotency_key', '=', finalizeKey)
          .where('status', 'in', ['queued', 'running', 'waiting_ai'])
          .returning('id')
          .executeTakeFirst();
        finalizedRunId = finalized?.id ?? null;
      }
      return {
        runId: finalizedRunId,
        status: 'skipped',
        reasonCode: 'FLOW_NOT_ENABLED',
        deduplicated: false,
        stepsExecuted: 0,
        proposalsEnqueued: [],
      };
    }

    if (!initialFlow.enabled_by) {
      await ctx.trx
        .updateTable('ludy_kernel.automation_flow')
        .set({ status: 'paused', paused_reason: 'actor_permission_lost', updated_at: ctx.now })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', initialFlow.id)
        .execute();
      return {
        runId: null,
        status: 'blocked',
        reasonCode: 'ACTOR_REVOKED',
        deduplicated: false,
        stepsExecuted: 0,
        proposalsEnqueued: [],
      };
    }

    let flow = initialFlow;
    let actingUserId: string = initialFlow.enabled_by;

    const normalizedForKey =
      input.triggerEventType === 'hr.payslip.published'
        ? normalizeTriggerEvent(input.triggerEventType, input.rawPayload)
        : null;
    const payslipRunId = normalizedForKey?.ids.runId ?? normalizedForKey?.recordId ?? null;
    const idempotencyKey =
      input.idempotencyKey ??
      (payslipRunId ? `hr.payslip.published:${payslipRunId}` : `event:${input.triggerEventId}`);
    const leaseExpiresAt = new Date(ctx.now.getTime() + FLOW_LIMITS.LEASE_SECONDS * 1000);

    // Crash-safe deduplication and lease claim/reclaim (FOR UPDATE SKIP LOCKED).
    const existingLocked = await ctx.trx
      .selectFrom('ludy_kernel.automation_flow_run')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('flow_id', '=', flow.id)
      .where('idempotency_key', '=', idempotencyKey)
      .forUpdate()
      .skipLocked()
      .executeTakeFirst();

    const checkLiveActor = async (): Promise<AutomationActorContext | null> => {
      const candidate = await loadAutomationActorContext(ctx, actingUserId);
      const valid =
        candidate !== null &&
        candidate.activeMember &&
        candidate.accountActive &&
        (candidate.role === 'owner' || candidate.role === 'admin') &&
        (flow.legal_entity_id === null || actorHasEntityAccess(candidate, flow.legal_entity_id));
      return valid ? candidate : null;
    };

    const checkModulesEnabled = async (): Promise<boolean> => {
      let offApps: readonly string[] | null = null;
      for (const mod of flow.required_modules) {
        if (mod === 'kernel') continue;
        if (ctx.appEnabled) {
          if (!(await ctx.appEnabled(mod))) return false;
        } else {
          if (offApps === null) offApps = await offAppsOf(ctx.trx, ctx.orgId);
          if (!ctx.installed(mod) || offApps.includes(mod)) return false;
        }
      }
      return true;
    };

    let runId: string;
    let startStepIndex = 0;
    let actorCtx: AutomationActorContext;
    const stepOutputs = new Map<string, Map<string, unknown>>();
    const priorStepModes = new Map<string, string>();
    const taintedStepIds = new Set<string>();
    const proposalsEnqueued: string[] = [];

    if (existingLocked) {
      if (TERMINAL_RUN_STATUSES.has(existingLocked.status)) {
        return {
          runId: existingLocked.id,
          status: existingLocked.status as FlowRunStatus,
          reasonCode: existingLocked.reason_code,
          deduplicated: true,
          stepsExecuted: 0,
          proposalsEnqueued: [],
        };
      }
      const existingLease = existingLocked.lease_expires_at
        ? new Date(existingLocked.lease_expires_at)
        : null;
      if (existingLease && existingLease > ctx.now) {
        // When a worker retry arrives for an already-parked waiting_ai run (e.g., boss.send to automation-flow-ai failed
        // after waiting_ai committed), only re-emit pendingAiStep when no AI worker holds an active non-expired 'running'
        // claim and the step has not already reached a terminal state (flowRecordAiStep atomically transitions both
        // step_run and run.status = 'queued' in one transaction, so a terminal step row cannot advance via waiting_ai).
        // If a 'running' claim has expired (started_at + LEASE_SECONDS <= now), re-emitting pendingAiStep allows recovery (#13631).
        let pendingRetry: FlowPendingAiStep | undefined;
        if (existingLocked.status === 'waiting_ai' && input.deferAiSteps === true) {
          const activeClaim = await ctx.trx
            .selectFrom('ludy_kernel.automation_flow_step_run')
            .select(['status', 'started_at'])
            .where('org_id', '=', ctx.orgId)
            .where('run_id', '=', existingLocked.id)
            .where('step_index', '=', existingLocked.next_step_index)
            .executeTakeFirst();
          const hasActiveRunningClaim =
            activeClaim?.status === 'running' &&
            new Date(activeClaim.started_at).getTime() + FLOW_LIMITS.LEASE_SECONDS * 1000 > ctx.now.getTime();
          const stepAlreadyTerminal =
            activeClaim !== undefined && TERMINAL_STEP_STATUSES.has(activeClaim.status);
          if (!hasActiveRunningClaim && !stepAlreadyTerminal) {
            const parsedRetrySteps = zFlowSteps.safeParse(flow.steps);
            const retryStep = parsedRetrySteps.success
              ? parsedRetrySteps.data[existingLocked.next_step_index]
              : undefined;
            if (retryStep && retryStep.kind === 'ai') {
              pendingRetry = {
                flowId: flow.id,
                runId: existingLocked.id,
                stepIndex: existingLocked.next_step_index,
                stepId: retryStep.id,
                actionType: retryStep.actionType as FlowAiAction,
                idempotencyKey: existingLocked.idempotency_key,
                triggerEventId: existingLocked.trigger_event_id,
                triggerEventType: existingLocked.trigger_event_type as FlowTriggerEvent,
                rawPayload: input.rawPayload,
                triggerActorUserId: input.triggerActorUserId ?? null,
              };
            }
          }
        }
        return {
          runId: existingLocked.id,
          status: existingLocked.status as FlowRunStatus,
          reasonCode: 'LEASE_ACTIVE',
          deduplicated: true,
          stepsExecuted: 0,
          proposalsEnqueued: [],
          ...(pendingRetry ? { pendingAiStep: pendingRetry } : {}),
        };
      }
      const failResumed = async (
        status: FlowRunStatus,
        reasonCode: string,
      ): Promise<FlowDispatchResult> => {
        await ctx.trx
          .updateTable('ludy_kernel.automation_flow_run')
          .set({
            status,
            reason_code: reasonCode,
            lease_expires_at: null,
            updated_at: ctx.now,
            finished_at: ctx.now,
          })
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', existingLocked.id)
          .execute();
        ctx.audit({
          flow_id: flow.id,
          run_id: existingLocked.id,
          status,
          reason_code: reasonCode,
          acting_user_id: actingUserId,
          proposals_enqueued: 0,
        });
        return {
          runId: existingLocked.id,
          status,
          reasonCode,
          deduplicated: false,
          stepsExecuted: 0,
          proposalsEnqueued: [],
        };
      };

      // Fail closed if flow definition or acting user changed while the run lease was expired.
      if (
        existingLocked.flow_version !== flow.version ||
        existingLocked.acting_user_id !== actingUserId
      ) {
        return failResumed('failed', 'FLOW_VERSION_CHANGED');
      }

      // Re-verify loop/recursion lineage BEFORE reclaiming the expired lease.
      const resumedLineage = await resolveLineage(
        ctx.trx,
        ctx.orgId,
        flow.id,
        existingLocked.trigger_event_id,
      );
      if (resumedLineage.loopBlock) {
        return failResumed('blocked', resumedLineage.loopBlock);
      }

      // Re-verify live acting_user_id privilege BEFORE reclaiming the expired lease.
      const liveActor = await checkLiveActor();
      if (!liveActor) {
        await autoPauseAndAlert(ctx, flow.id, existingLocked.id, 'actor_permission_lost');
        return failResumed('blocked', 'ACTOR_REVOKED');
      }
      actorCtx = liveActor;

      if (!(await checkModulesEnabled())) {
        return failResumed('skipped', 'MODULE_DISABLED');
      }

      // Lease expired and all live guards passed: reclaim atomically and resume from next_step_index.
      runId = existingLocked.id;
      startStepIndex = existingLocked.next_step_index;
      await ctx.trx
        .updateTable('ludy_kernel.automation_flow_run')
        .set({
          status: 'running',
          lease_expires_at: leaseExpiresAt,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', runId)
        .execute();

      const priorSteps = await ctx.trx
        .selectFrom('ludy_kernel.automation_flow_step_run')
        .selectAll()
        .where('org_id', '=', ctx.orgId)
        .where('run_id', '=', runId)
        .orderBy('step_index', 'asc')
        .execute();
      for (const ps of priorSteps) {
        stepOutputs.set(ps.step_id, new Map(Object.entries(asRecord(ps.output_summary))));
        priorStepModes.set(ps.step_id, ps.execution_mode);
        if (ps.tainted_output) taintedStepIds.add(ps.step_id);
        if (ps.proposal_id) proposalsEnqueued.push(ps.proposal_id);
      }
    } else {
      // Check if another worker currently holds the lock on an existing row.
      const lockedElsewhere = await ctx.trx
        .selectFrom('ludy_kernel.automation_flow_run')
        .select(['id', 'status'])
        .where('org_id', '=', ctx.orgId)
        .where('flow_id', '=', flow.id)
        .where('idempotency_key', '=', idempotencyKey)
        .executeTakeFirst();
      if (lockedElsewhere) {
        return {
          runId: lockedElsewhere.id,
          status: lockedElsewhere.status as FlowRunStatus,
          reasonCode: 'LEASE_ACTIVE',
          deduplicated: true,
          stepsExecuted: 0,
          proposalsEnqueued: [],
        };
      }

      // Serialize new run admissions per org BEFORE checking caps or inserting the run row.
      await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('automation_flow_dispatch:' || ${ctx.orgId}::text))`.execute(
        ctx.trx,
      );

      // Re-read the flow row after acquiring the org dispatch lock so concurrent
      // auto-pauses (circuit breaker, actor_permission_lost) or admin edits are visible.
      const freshFlow = await ctx.trx
        .selectFrom('ludy_kernel.automation_flow')
        .selectAll()
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', flow.id)
        .executeTakeFirst();
      if (
        !freshFlow ||
        freshFlow.status !== 'enabled' ||
        freshFlow.trigger_event !== input.triggerEventType
      ) {
        return {
          runId: null,
          status: 'skipped',
          reasonCode: 'FLOW_NOT_ENABLED',
          deduplicated: false,
          stepsExecuted: 0,
          proposalsEnqueued: [],
        };
      }
      if (!freshFlow.enabled_by) {
        return {
          runId: null,
          status: 'blocked',
          reasonCode: 'ACTOR_REVOKED',
          deduplicated: false,
          stepsExecuted: 0,
          proposalsEnqueued: [],
        };
      }
      flow = freshFlow;
      actingUserId = freshFlow.enabled_by;

      const lineage = await resolveLineage(ctx.trx, ctx.orgId, flow.id, input.triggerEventId);
      const storedDepth = Math.min(lineage.recursionDepth, FLOW_LIMITS.MAX_RECURSION_DEPTH);

      const insertTerminalRun = async (
        status: FlowRunStatus,
        reasonCode: string,
      ): Promise<FlowDispatchResult> => {
        const created = await ctx.trx
          .insertInto('ludy_kernel.automation_flow_run')
          .values({
            org_id: ctx.orgId,
            flow_id: flow.id,
            flow_version: flow.version,
            trigger_event_id: input.triggerEventId,
            trigger_event_type: input.triggerEventType,
            idempotency_key: idempotencyKey,
            causation_root_event_id: lineage.causationRootEventId,
            causation_parent_run_id: lineage.causationParentRunId,
            recursion_depth: storedDepth,
            acting_user_id: actingUserId,
            next_step_index: 0,
            status,
            reason_code: reasonCode,
            lease_expires_at: null,
            started_at: ctx.now,
            updated_at: ctx.now,
            finished_at: ctx.now,
          })
          .onConflict((oc) => oc.columns(['org_id', 'flow_id', 'idempotency_key']).doNothing())
          .returning('id')
          .executeTakeFirst();
        if (!created) {
          return {
            runId: null,
            status: 'skipped',
            reasonCode: 'DUPLICATE_RUN',
            deduplicated: true,
            stepsExecuted: 0,
            proposalsEnqueued: [],
          };
        }
        if (reasonCode === 'ACTOR_REVOKED') {
          await autoPauseAndAlert(ctx, flow.id, created.id, 'actor_permission_lost');
        }
        ctx.audit({
          flow_id: flow.id,
          run_id: created.id,
          status,
          reason_code: reasonCode,
          acting_user_id: actingUserId,
          proposals_enqueued: 0,
        });
        return {
          runId: created.id,
          status,
          reasonCode,
          deduplicated: false,
          stepsExecuted: 0,
          proposalsEnqueued: [],
        };
      };

      // 1. Loop / recursion guard (checked before inserting active run).
      if (lineage.loopBlock) {
        return insertTerminalRun('blocked', lineage.loopBlock);
      }

      // 2. Live acting_user_id authorization check.
      const liveActor = await checkLiveActor();
      if (!liveActor) {
        return insertTerminalRun('blocked', 'ACTOR_REVOKED');
      }
      actorCtx = liveActor;

      // 3. Required modules enabled and entitled check.
      if (!(await checkModulesEnabled())) {
        return insertTerminalRun('skipped', 'MODULE_DISABLED');
      }

      // 4. Rate caps (checked under the org advisory lock BEFORE inserting a running row).
      const capCheck = await checkRateCaps(ctx.trx, ctx.orgId, flow.id, ctx.now);
      if (!capCheck.ok) {
        if (capCheck.kind === 'concurrency' && input.deferOnConcurrencyCap === true) {
          return {
            runId: null,
            status: 'queued',
            reasonCode: 'CONCURRENCY_BUSY',
            deduplicated: false,
            stepsExecuted: 0,
            proposalsEnqueued: [],
            deferredConcurrency: true,
          };
        }
        const dropped = await insertTerminalRun('blocked', 'RATE_LIMITED');
        if (!dropped.deduplicated) {
          await alertFlowRateLimited(ctx, flow.id, flow.legal_entity_id, capCheck.cap);
        }
        return dropped;
      }

      const createdRun = await ctx.trx
        .insertInto('ludy_kernel.automation_flow_run')
        .values({
          org_id: ctx.orgId,
          flow_id: flow.id,
          flow_version: flow.version,
          trigger_event_id: input.triggerEventId,
          trigger_event_type: input.triggerEventType,
          idempotency_key: idempotencyKey,
          causation_root_event_id: lineage.causationRootEventId,
          causation_parent_run_id: lineage.causationParentRunId,
          recursion_depth: storedDepth,
          acting_user_id: actingUserId,
          next_step_index: 0,
          status: 'running',
          lease_expires_at: leaseExpiresAt,
          started_at: ctx.now,
          updated_at: ctx.now,
        })
        .onConflict((oc) => oc.columns(['org_id', 'flow_id', 'idempotency_key']).doNothing())
        .returning('id')
        .executeTakeFirst();

      const stampCronSwept = async () => {
        if (flow.trigger_type !== 'schedule' || flow.trigger_event !== 'schedule.cron') return;
        // Clamp last_swept_at to the end of the candidate's Vietnam-time cron hour so a candidate
        // enqueued at H:59:58 and dispatched at (H+1):00:01 never marks hour H+1 as already swept.
        const cronMatch = /:cron:(\d{4}-\d{2}-\d{2})T(\d{2})$/.exec(idempotencyKey);
        const windowEnd = cronMatch
          ? new Date(`${cronMatch[1]}T${cronMatch[2]}:59:59.999+07:00`)
          : null;
        const sweptAt =
          windowEnd && !Number.isNaN(windowEnd.getTime()) && ctx.now.getTime() > windowEnd.getTime()
            ? windowEnd
            : ctx.now;
        await sql`
          UPDATE ludy_kernel.automation_flow
          SET last_swept_at = GREATEST(COALESCE(last_swept_at, '1970-01-01T00:00:00Z'::timestamptz), ${sweptAt}::timestamptz)
          WHERE org_id = ${ctx.orgId}::uuid
            AND id = ${flow.id}::uuid`.execute(ctx.trx);
      };

      if (!createdRun) {
        await stampCronSwept();
        return {
          runId: null,
          status: 'skipped',
          reasonCode: 'DUPLICATE_RUN',
          deduplicated: true,
          stepsExecuted: 0,
          proposalsEnqueued: [],
        };
      }
      runId = createdRun.id;
      await stampCronSwept();
    }

    const finalizeRun = async (
      status: FlowRunStatus,
      reasonCode: string | null,
      nextStepIndex: number,
      stepsExecuted: number,
    ): Promise<FlowDispatchResult> => {
      await ctx.trx
        .updateTable('ludy_kernel.automation_flow_run')
        .set({
          status,
          reason_code: reasonCode,
          next_step_index: nextStepIndex,
          lease_expires_at: null,
          updated_at: ctx.now,
          finished_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', runId)
        .execute();

      ctx.audit({
        flow_id: flow.id,
        run_id: runId,
        status,
        reason_code: reasonCode,
        acting_user_id: actingUserId,
        proposals_enqueued: proposalsEnqueued.length,
      });

      return {
        runId,
        status,
        reasonCode,
        deduplicated: false,
        stepsExecuted,
        proposalsEnqueued,
      };
    };

    // 5. Hydrate authoritative trigger record & enforce entity / confidentiality guards.
    const normalizedRef = normalizeTriggerEvent(input.triggerEventType, input.rawPayload);
    const taxDeadlineCandidate =
      input.triggerEventType === 'finance.tax_deadline.approaching'
        ? await fetchTaxDeadlineCandidateForDispatch(
            ctx,
            normalizedRef,
            actorCtx,
            flow.legal_entity_id,
          )
        : undefined;
    const payableOverdueCandidate =
      input.triggerEventType === 'finance.payable.overdue'
        ? await fetchPayableOverdueCandidateForDispatch(
            ctx,
            normalizedRef,
            actorCtx,
            flow.legal_entity_id,
            asRecord(flow.trigger_config),
          )
        : undefined;
    const advanceOverdueCandidate =
      input.triggerEventType === 'finance.advance.overdue'
        ? await fetchAdvanceOverdueCandidateForDispatch(
            ctx,
            normalizedRef,
            actorCtx,
            flow.legal_entity_id,
            asRecord(flow.trigger_config),
          )
        : undefined;
    const bankBalanceMismatchCandidate =
      input.triggerEventType === 'finance.bank.balance_mismatch'
        ? await fetchBankBalanceMismatchCandidateForDispatch(
            ctx,
            normalizedRef,
            actorCtx,
            flow.legal_entity_id,
          )
        : undefined;
    const stockLowCandidate =
      input.triggerEventType === 'finance.stock.low'
        ? await fetchStockLowCandidateForDispatch(
            ctx,
            normalizedRef,
            actorCtx,
            flow.legal_entity_id,
            asRecord(flow.trigger_config),
          )
        : undefined;
    const fxRevaluationCandidate =
      input.triggerEventType === 'finance.fx.revaluation_due'
        ? await fetchFxRevaluationCandidateForDispatch(
            ctx,
            normalizedRef,
            actorCtx,
            flow.legal_entity_id,
          )
        : undefined;
    const depreciationDueCandidate =
      input.triggerEventType === 'finance.depreciation.due'
        ? await fetchDepreciationDueCandidateForDispatch(
            ctx,
            normalizedRef,
            actorCtx,
            flow.legal_entity_id,
          )
        : undefined;
    const recurringSalesDueCandidate =
      input.triggerEventType === 'finance.recurring_sales.due'
        ? await fetchRecurringSalesDueCandidateForDispatch(
            ctx,
            normalizedRef,
            actorCtx,
            flow.legal_entity_id,
            asRecord(flow.trigger_config),
          )
        : undefined;
    const stockLotExpiringCandidate =
      input.triggerEventType === 'finance.stock_lot.expiring_soon'
        ? await fetchStockLotExpiringCandidateForDispatch(
            ctx,
            normalizedRef,
            actorCtx,
            flow.legal_entity_id,
            asRecord(flow.trigger_config),
          )
        : undefined;
    const fctUnassessedCandidate =
      input.triggerEventType === 'finance.fct.unassessed_due'
        ? await fetchFctUnassessedCandidateForDispatch(
            ctx,
            normalizedRef,
            actorCtx,
            flow.legal_entity_id,
          )
        : undefined;
    const missingInvoicesCandidate =
      input.triggerEventType === 'finance.missing_invoices.detected'
        ? await fetchMissingInvoicesCandidateForDispatch(
            ctx,
            normalizedRef,
            actorCtx,
            flow.legal_entity_id,
          )
        : undefined;
    const documentRequestOverdueCandidate =
      input.triggerEventType === 'finance.document_request.overdue'
        ? await fetchDocumentRequestOverdueCandidateForDispatch(
            ctx,
            normalizedRef,
            actorCtx,
            flow.legal_entity_id,
          )
        : undefined;
    const balanceConfirmationDisputedCandidate =
      input.triggerEventType === 'finance.balance_confirmation.disputed_unhandled'
        ? await fetchBalanceConfirmationDisputedCandidateForDispatch(
            ctx,
            normalizedRef,
            actorCtx,
            flow.legal_entity_id,
          )
        : undefined;
    const einvoiceNoticePendingCandidate =
      input.triggerEventType === 'finance.einvoice_notice.pending_followup'
        ? await fetchEinvoiceNoticePendingCandidateForDispatch(
            ctx,
            normalizedRef,
            actorCtx,
            flow.legal_entity_id,
          )
        : undefined;
    const misaAmisPushAttentionCandidate =
      input.triggerEventType === 'finance.misa_amis_push.attention_needed'
        ? await fetchMisaAmisPushAttentionCandidateForDispatch(
            ctx,
            normalizedRef,
            actorCtx,
            flow.legal_entity_id,
          )
        : undefined;
    const bankFeedSyncAttentionCandidate =
      input.triggerEventType === 'finance.bank_feed.sync_attention'
        ? await fetchBankFeedSyncAttentionCandidateForDispatch(
            ctx,
            normalizedRef,
            actorCtx,
            flow.legal_entity_id,
          )
        : undefined;
    const einvoiceDraftHealthCandidate =
      input.triggerEventType === 'finance.einvoice_draft.stuck_or_failed'
        ? await fetchEinvoiceDraftHealthCandidateForDispatch(
            ctx,
            normalizedRef,
            actorCtx,
            flow.legal_entity_id,
          )
        : undefined;
    const stockCountDraftOverdueCandidate =
      input.triggerEventType === 'finance.stock_count.draft_overdue'
        ? await fetchStockCountDraftOverdueCandidateForDispatch(
            ctx,
            normalizedRef,
            actorCtx,
            flow.legal_entity_id,
          )
        : undefined;
    const disbursementBatchAttentionCandidate =
      input.triggerEventType === 'finance.disbursement_batch.attention_needed'
        ? await fetchDisbursementBatchAttentionCandidateForDispatch(
            ctx,
            normalizedRef,
            actorCtx,
            flow.legal_entity_id,
          )
        : undefined;
    const sealCertExpiringCandidate =
      input.triggerEventType === 'sign.seal_cert.expiring_soon'
        ? await fetchSealCertExpiringCandidateForDispatch(
            ctx,
            normalizedRef,
            actorCtx,
            flow.legal_entity_id,
          )
        : undefined;
    const scheduledSendMissedCandidate =
      input.triggerEventType === 'sign.scheduled_send.missed'
        ? await fetchScheduledSendMissedCandidateForDispatch(
            ctx,
            normalizedRef,
            actorCtx,
            flow.legal_entity_id,
          )
        : undefined;
    const hydrated = await hydrateTriggerSnapshot(
      ctx.trx,
      ctx.orgId,
      input.triggerEventType,
      normalizedRef,
      actorCtx,
      flow.legal_entity_id,
      ctx.now,
      {
        flowId: flow.id,
        currentIdempotencyKey: idempotencyKey,
        triggerConfig: asRecord(flow.trigger_config),
        ...(taxDeadlineCandidate !== undefined ? { taxDeadlineCandidate } : {}),
        ...(payableOverdueCandidate !== undefined ? { payableOverdueCandidate } : {}),
        ...(advanceOverdueCandidate !== undefined ? { advanceOverdueCandidate } : {}),
        ...(bankBalanceMismatchCandidate !== undefined ? { bankBalanceMismatchCandidate } : {}),
        ...(stockLowCandidate !== undefined ? { stockLowCandidate } : {}),
        ...(fxRevaluationCandidate !== undefined ? { fxRevaluationCandidate } : {}),
        ...(depreciationDueCandidate !== undefined ? { depreciationDueCandidate } : {}),
        ...(recurringSalesDueCandidate !== undefined ? { recurringSalesDueCandidate } : {}),
        ...(stockLotExpiringCandidate !== undefined ? { stockLotExpiringCandidate } : {}),
        ...(fctUnassessedCandidate !== undefined ? { fctUnassessedCandidate } : {}),
        ...(missingInvoicesCandidate !== undefined ? { missingInvoicesCandidate } : {}),
        ...(documentRequestOverdueCandidate !== undefined ? { documentRequestOverdueCandidate } : {}),
        ...(balanceConfirmationDisputedCandidate !== undefined ? { balanceConfirmationDisputedCandidate } : {}),
        ...(einvoiceNoticePendingCandidate !== undefined ? { einvoiceNoticePendingCandidate } : {}),
        ...(misaAmisPushAttentionCandidate !== undefined ? { misaAmisPushAttentionCandidate } : {}),
        ...(bankFeedSyncAttentionCandidate !== undefined ? { bankFeedSyncAttentionCandidate } : {}),
        ...(einvoiceDraftHealthCandidate !== undefined ? { einvoiceDraftHealthCandidate } : {}),
        ...(stockCountDraftOverdueCandidate !== undefined ? { stockCountDraftOverdueCandidate } : {}),
        ...(disbursementBatchAttentionCandidate !== undefined ? { disbursementBatchAttentionCandidate } : {}),
        ...(sealCertExpiringCandidate !== undefined ? { sealCertExpiringCandidate } : {}),
        ...(scheduledSendMissedCandidate !== undefined ? { scheduledSendMissedCandidate } : {}),
      },
    );
    if (!hydrated.ok) {
      return finalizeRun('blocked', hydrated.reasonCode, startStepIndex, 0);
    }

    const triggerMap = new Map<string, unknown>(Object.entries(hydrated.values));

    // 6. Evaluate deterministic conditions on fresh runs.
    if (startStepIndex === 0) {
      const parsedConditions = zFlowConditions.safeParse(flow.conditions);
      const conditions: FlowConditions = parsedConditions.success
        ? parsedConditions.data
        : { combinator: 'and', rules: [] };
      const matched = evaluateFlowConditions(
        conditions,
        triggerMap,
        FLOW_TRIGGER_SPECS[input.triggerEventType].fields,
      );
      if (!matched) {
        await ctx.trx
          .updateTable('ludy_kernel.automation_flow')
          .set({ consecutive_fails: 0, updated_at: ctx.now })
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', flow.id)
          .where('consecutive_fails', '>', 0)
          .execute();
        return finalizeRun('skipped', 'CONDITIONS_NOT_MET', 0, 0);
      }
      if (input.triggerEventType === 'sign.envelope.attention_needed') {
        const allowedReasons = resolveSignAttentionAllowedReasons(conditions, flow.template_key);
        const currentReason = normalizeSignAttentionReason(triggerMap.get('envelope.reason'));
        if (!currentReason || !allowedReasons.includes(currentReason)) {
          await ctx.trx
            .updateTable('ludy_kernel.automation_flow')
            .set({ consecutive_fails: 0, updated_at: ctx.now })
            .where('org_id', '=', ctx.orgId)
            .where('id', '=', flow.id)
            .where('consecutive_fails', '>', 0)
            .execute();
          return finalizeRun('skipped', 'CONDITIONS_NOT_MET', 0, 0);
        }
      }
    }

    // 7. Sequential step execution from startStepIndex.
    const parsedSteps = zFlowSteps.safeParse(flow.steps);
    if (!parsedSteps.success) {
      return finalizeRun('failed', 'INVALID_FLOW_STEPS', startStepIndex, 0);
    }
    const steps = parsedSteps.data;

    // On resume of a confidential trigger run, prior AI steps that completed via deterministic fallback
    // had their persisted output_summary redacted to { redacted: true } for trace confidentiality.
    // Recompute their safe, non-confidential deterministic fallback output in memory ONLY when the
    // persisted execution_mode is 'ai_fallback' (never for 'skipped' steps) so downstream
    // {{steps.<ai>.*}} templates resolve cleanly without writing unredacted text to step traces.
    if (startStepIndex > 0 && hydrated.confidential) {
      const resumeSnapshot: FlowSnapshotContext = { trigger: triggerMap, steps: stepOutputs };
      for (let i = 0; i < Math.min(startStepIndex, steps.length); i += 1) {
        const priorStep = steps[i]!;
        if (priorStep.kind !== 'ai') continue;
        if (priorStepModes.get(priorStep.id) !== 'ai_fallback') continue;
        const stored = stepOutputs.get(priorStep.id);
        if (!stored || stored.get('redacted') !== true) continue;
        const rawFallback =
          typeof priorStep.config.fallbackBody === 'string' && priorStep.config.fallbackBody.trim().length > 0
            ? priorStep.config.fallbackBody
            : typeof priorStep.config.fallbackText === 'string' && priorStep.config.fallbackText.trim().length > 0
              ? priorStep.config.fallbackText
              : '';
        const fallbackText =
          rawFallback.length > 0
            ? truncateUtf8Bytes(
                resolveStepString(rawFallback, resumeSnapshot, taintedStepIds, 1500).value,
                1500,
              )
            : 'Ludy Flow deterministic fallback';
        const fallbackSubject =
          typeof priorStep.config.fallbackSubject === 'string' && priorStep.config.fallbackSubject.trim().length > 0
            ? truncateUtf8Bytes(
                resolveStepString(priorStep.config.fallbackSubject, resumeSnapshot, taintedStepIds, 140).value,
                140,
              )
            : 'Ludy Flow';
        const rawLabels = Array.isArray(priorStep.config.allowedLabels)
          ? priorStep.config.allowedLabels
              .filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
              .slice(0, 10)
          : ['sales', 'support', 'billing', 'general'];
        const allowedLabels = rawLabels.length > 0 ? rawLabels : ['general'];
        const requestedFallbackLabel =
          typeof priorStep.config.fallbackLabel === 'string' ? priorStep.config.fallbackLabel.trim() : '';
        const fallbackLabel =
          requestedFallbackLabel && allowedLabels.includes(requestedFallbackLabel)
            ? requestedFallbackLabel
            : allowedLabels[0]!;
        const recomputed: Record<string, unknown> =
          priorStep.actionType === 'ai.classify'
            ? { label: fallbackLabel, urgency: 'normal', reason: fallbackText }
            : priorStep.actionType === 'ai.summarize'
              ? { summary: fallbackText, keyPoints: [] }
              : priorStep.actionType === 'ai.draft'
                ? { subject: fallbackSubject, body: fallbackText }
                : { extracted: {}, missingFields: [] };
        stepOutputs.set(priorStep.id, new Map(Object.entries(recomputed)));
      }
    }

    // Pre-flight Messenger channel membership check for static channelId steps (auto-pause if acting user lacks access).
    for (let idx = startStepIndex; idx < steps.length; idx += 1) {
      const step = steps[idx]!;
      if (step.actionType === 'messenger.message.system_post' && isUuid(step.config.channelId)) {
        const channelMember = await ctx.trx
          .selectFrom('ludy_messenger.channel_member')
          .select('id')
          .where('org_id', '=', ctx.orgId)
          .where('channel_id', '=', step.config.channelId)
          .where('user_id', '=', actingUserId)
          .executeTakeFirst();
        if (!channelMember) {
          await autoPauseAndAlert(ctx, flow.id, runId, 'actor_permission_lost');
          return finalizeRun('blocked', 'ACTOR_REVOKED', startStepIndex, 0);
        }
      }
    }

    const snapshot: FlowSnapshotContext = {
      trigger: triggerMap,
      steps: stepOutputs,
    };

    const resolvedTriggerActors = await resolveRunLineageUserActors(
      ctx.trx,
      ctx.orgId,
      runId,
      input.triggerActorUserId,
    );
    const resolvedTriggerActorUserId =
      resolvedTriggerActors.triggerActorIds[0] ?? input.triggerActorUserId ?? null;

    let nextStepIndex = startStepIndex;
    let stepsExecutedCount = 0;
    let hasWaitingApproval = proposalsEnqueued.length > 0;
    let hasFailure = false;
    let lastErrorCode: string | null = null;
    let stoppedEarly = false;

    const recordEmittedSince = async (emittedBefore: number, stepRunId: string): Promise<void> => {
      const allEmitted = ctx.emittedEventIds ? ctx.emittedEventIds() : [];
      if (allEmitted.length <= emittedBefore) return;
      const newIds = allEmitted.slice(emittedBefore);
      for (const eventId of newIds) {
        if (!isUuid(eventId)) continue;
        await ctx.trx
          .insertInto('ludy_kernel.automation_flow_emitted_event')
          .values({
            org_id: ctx.orgId,
            event_id: eventId,
            run_id: runId,
            step_run_id: stepRunId,
          })
          .onConflict((oc) => oc.columns(['org_id', 'event_id']).doNothing())
          .execute();
      }
    };

    const insertStepRun = async (row: {
      stepIndex: number;
      step: FlowStep;
      stepIdempotencyKey: string;
      riskTier: FlowRisk;
      executionMode: FlowStepExecutionMode;
      status: FlowStepStatus;
      taintedOutput: boolean;
      targetCommand: string | null;
      proposalId: string | null;
      inputSummary: Record<string, unknown>;
      outputSummary: Record<string, unknown>;
      errorCode: string | null;
    }): Promise<string> => {
      const inserted = await ctx.trx
        .insertInto('ludy_kernel.automation_flow_step_run')
        .values({
          org_id: ctx.orgId,
          run_id: runId,
          step_index: row.stepIndex,
          step_id: row.step.id,
          step_kind: row.step.kind,
          action_type: row.step.actionType,
          risk_tier: row.riskTier,
          execution_mode: row.executionMode,
          status: row.status,
          tainted_output: row.taintedOutput,
          target_command: row.targetCommand,
          step_idempotency_key: row.stepIdempotencyKey,
          proposal_id: row.proposalId,
          ai_step_id: null,
          input_summary: serializeStepSummary(row.inputSummary, hydrated.confidential),
          output_summary: serializeStepSummary(row.outputSummary, hydrated.confidential),
          error_code: row.errorCode,
          started_at: ctx.now,
          finished_at: ctx.now,
        })
        .onConflict((oc) => oc.columns(['org_id', 'run_id', 'step_index']).doNothing())
        .returning('id')
        .executeTakeFirst();
      if (inserted) return inserted.id;
      const existing = await ctx.trx
        .selectFrom('ludy_kernel.automation_flow_step_run')
        .select(['id', 'status'])
        .where('org_id', '=', ctx.orgId)
        .where('run_id', '=', runId)
        .where('step_index', '=', row.stepIndex)
        .executeTakeFirstOrThrow();
      if (existing.status === 'running') {
        await ctx.trx
          .updateTable('ludy_kernel.automation_flow_step_run')
          .set({
            execution_mode: row.executionMode,
            status: row.status,
            tainted_output: row.taintedOutput,
            target_command: row.targetCommand,
            proposal_id: row.proposalId,
            input_summary: serializeStepSummary(row.inputSummary, hydrated.confidential),
            output_summary: serializeStepSummary(row.outputSummary, hydrated.confidential),
            error_code: row.errorCode,
            finished_at: ctx.now,
          })
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', existing.id)
          .execute();
      }
      return existing.id;
    };

    for (let stepIndex = startStepIndex; stepIndex < steps.length; stepIndex += 1) {
      const step = steps[stepIndex]!;
      const stepIdempotencyKey = `flow:${runId}:step:${stepIndex}`;

      // Defense-in-depth: never re-run an already-recorded terminal step on lease resume.
      const existingStep = await ctx.trx
        .selectFrom('ludy_kernel.automation_flow_step_run')
        .selectAll()
        .where('org_id', '=', ctx.orgId)
        .where('run_id', '=', runId)
        .where('step_index', '=', stepIndex)
        .executeTakeFirst();
      if (existingStep && TERMINAL_STEP_STATUSES.has(existingStep.status)) {
        if (existingStep.status === 'failed' || existingStep.status === 'refused') {
          hasFailure = true;
          lastErrorCode = existingStep.error_code ?? 'STEP_FAILED';
          nextStepIndex = stepIndex + 1;
          break;
        }
        stepOutputs.set(step.id, new Map(Object.entries(asRecord(existingStep.output_summary))));
        if (existingStep.tainted_output) taintedStepIds.add(step.id);
        nextStepIndex = stepIndex + 1;
        continue;
      }

      const meta = FLOW_ACTION_REGISTRY[step.actionType];
      if (!meta) {
        hasFailure = true;
        lastErrorCode = 'ACTION_NOT_ALLOWED';
        await insertStepRun({
          stepIndex,
          step,
          stepIdempotencyKey,
          riskTier: 'R3',
          executionMode: 'skipped',
          status: 'refused',
          taintedOutput: false,
          targetCommand: step.actionType,
          proposalId: null,
          inputSummary: { actionType: step.actionType },
          outputSummary: {},
          errorCode: 'ACTION_NOT_ALLOWED',
        });
        nextStepIndex = stepIndex + 1;
        break;
      }

      const emittedBefore = ctx.emittedEventIds ? ctx.emittedEventIds().length : 0;

      // Optional per-step deterministic guard (e.g., Template #8 skipping voucher proposal when one already exists).
      if (step.when) {
        const stepMatches = evaluateFlowConditions(
          { combinator: 'and', rules: [step.when] },
          triggerMap,
          FLOW_TRIGGER_SPECS[input.triggerEventType].fields,
        );
        if (!stepMatches) {
          await insertStepRun({
            stepIndex,
            step,
            stepIdempotencyKey,
            riskTier: meta.risk,
            executionMode: 'skipped',
            status: 'skipped',
            taintedOutput: false,
            targetCommand: meta.mode === 'ai' ? null : step.actionType,
            proposalId: null,
            inputSummary: { actionType: step.actionType },
            outputSummary: {},
            errorCode: 'STEP_CONDITION_NOT_MET',
          });
          nextStepIndex = stepIndex + 1;
          stepsExecutedCount += 1;
          await ctx.trx
            .updateTable('ludy_kernel.automation_flow_run')
            .set({ next_step_index: nextStepIndex, updated_at: ctx.now })
            .where('org_id', '=', ctx.orgId)
            .where('id', '=', runId)
            .execute();
          continue;
        }
      }

      // Branch 1: AI step. When called by the zero-egress automation-flow-run worker (deferAiSteps: true),
      // park the run in waiting_ai and hand off to the provider:ai queue (automation-flow-ai).
      // Direct callers without deferAiSteps keep deterministic AI-off degradation.
      if (meta.mode === 'ai') {
        if (input.deferAiSteps === true) {
          await ctx.trx
            .updateTable('ludy_kernel.automation_flow_run')
            .set({
              status: 'waiting_ai',
              next_step_index: stepIndex,
              lease_expires_at: leaseExpiresAt,
              updated_at: ctx.now,
            })
            .where('org_id', '=', ctx.orgId)
            .where('id', '=', runId)
            .execute();

          return {
            runId,
            status: 'waiting_ai',
            reasonCode: null,
            deduplicated: false,
            stepsExecuted: stepsExecutedCount,
            proposalsEnqueued,
            pendingAiStep: {
              runId,
              flowId: flow.id,
              stepIndex,
              stepId: step.id,
              actionType: step.actionType as FlowAiAction,
              idempotencyKey,
              triggerEventId: input.triggerEventId,
              triggerEventType: input.triggerEventType,
              rawPayload: input.rawPayload,
              triggerActorUserId: resolvedTriggerActorUserId,
            },
          };
        }

        const mode = step.onAiUnavailable ?? 'use_deterministic_fallback';
        const aiUnavailableCode = hydrated.confidential ? 'CONFIDENTIAL_AI_BLOCKED' : 'AI_OFF';
        if (mode === 'use_deterministic_fallback') {
          const isBudgetAlert =
            input.triggerEventType === 'finance.expense_budget.threshold_crossed' &&
            step.actionType === 'ai.summarize';
          const isMonthEndKickoff =
            input.triggerEventType === 'finance.month_end.approaching' &&
            step.actionType === 'ai.summarize';
          const isTaxDeadlineCheck =
            input.triggerEventType === 'finance.tax_deadline.approaching' &&
            step.actionType === 'ai.summarize';
          const isPayableOverdueReview =
            input.triggerEventType === 'finance.payable.overdue' &&
            step.actionType === 'ai.summarize';
          const isAdvanceOverdueReview =
            input.triggerEventType === 'finance.advance.overdue' &&
            step.actionType === 'ai.summarize';
          const isOriginalFlagged =
            input.triggerEventType === 'kernel.proposal.original_flagged' &&
            step.actionType === 'ai.summarize';
          const isSignStuckViewedDraft =
            input.triggerEventType === 'sign.envelope.attention_needed' &&
            step.actionType === 'ai.draft' &&
            triggerMap.get('envelope.reason') === 'stuck_viewed';
          const isBankBalanceMismatchReview =
            input.triggerEventType === 'finance.bank.balance_mismatch' &&
            step.actionType === 'ai.summarize';
          const isStockLowReview =
            input.triggerEventType === 'finance.stock.low' &&
            step.actionType === 'ai.summarize';
          const isFxRevaluationReview =
            input.triggerEventType === 'finance.fx.revaluation_due' &&
            step.actionType === 'ai.summarize';
          const isDepreciationDueReview =
            input.triggerEventType === 'finance.depreciation.due' &&
            step.actionType === 'ai.summarize';
          const isRecurringSalesDueReview =
            input.triggerEventType === 'finance.recurring_sales.due' &&
            step.actionType === 'ai.summarize';
          const isStockLotExpiringReview =
            input.triggerEventType === 'finance.stock_lot.expiring_soon' &&
            step.actionType === 'ai.summarize';
          const isFctUnassessedReview =
            input.triggerEventType === 'finance.fct.unassessed_due' &&
            step.actionType === 'ai.summarize';
          const isMissingInvoicesReview =
            input.triggerEventType === 'finance.missing_invoices.detected' &&
            step.actionType === 'ai.summarize';
          const isDocumentRequestOverdueReview =
            input.triggerEventType === 'finance.document_request.overdue' &&
            step.actionType === 'ai.summarize';
          const isBalanceConfirmationDisputedReview =
            input.triggerEventType === 'finance.balance_confirmation.disputed_unhandled' &&
            step.actionType === 'ai.summarize';
          const isEinvoiceNoticePendingReview =
            input.triggerEventType === 'finance.einvoice_notice.pending_followup' &&
            step.actionType === 'ai.summarize';
          const isMisaAmisPushAttentionReview =
            input.triggerEventType === 'finance.misa_amis_push.attention_needed' &&
            step.actionType === 'ai.summarize';
          const isBankFeedSyncAttentionReview =
            input.triggerEventType === 'finance.bank_feed.sync_attention' &&
            step.actionType === 'ai.summarize';
          const isEinvoiceDraftHealthReview =
            input.triggerEventType === 'finance.einvoice_draft.stuck_or_failed' &&
            step.actionType === 'ai.summarize';
          const isStockCountDraftOverdueReview =
            input.triggerEventType === 'finance.stock_count.draft_overdue' &&
            step.actionType === 'ai.summarize';
          const isDisbursementBatchAttentionReview =
            input.triggerEventType === 'finance.disbursement_batch.attention_needed' &&
            step.actionType === 'ai.summarize';
          const isSealCertExpiringReview =
            input.triggerEventType === 'sign.seal_cert.expiring_soon' &&
            step.actionType === 'ai.summarize';
          const isScheduledSendMissedReview =
            input.triggerEventType === 'sign.scheduled_send.missed' &&
            step.actionType === 'ai.summarize';
          const fallbackLang: 'vi' | 'en' = step.config.language === 'en' ? 'en' : 'vi';
          const customFallbackBodyRaw =
            step.actionType === 'ai.draft' &&
            typeof step.config.fallbackBody === 'string' &&
            step.config.fallbackBody.trim().length > 0
              ? step.config.fallbackBody
              : typeof step.config.fallbackText === 'string' && step.config.fallbackText.trim().length > 0
                ? step.config.fallbackText
                : null;
          const customFallback =
            customFallbackBodyRaw !== null
              ? resolveStepString(customFallbackBodyRaw, snapshot, taintedStepIds, 1500)
              : null;
          const customFallbackSubject =
            step.actionType === 'ai.draft' &&
            typeof step.config.fallbackSubject === 'string' &&
            step.config.fallbackSubject.trim().length > 0
              ? resolveStepString(step.config.fallbackSubject, snapshot, taintedStepIds, 140)
              : null;
          const signStuckFallback = isSignStuckViewedDraft
            ? flowSignStuckViewedFallbackDraft(triggerMap, fallbackLang)
            : null;
          const fallbackText = customFallback
            ? truncateUtf8Bytes(customFallback.value, 1500)
            : isBudgetAlert
              ? flowBudgetFallbackSummary(triggerMap, fallbackLang)
              : isMonthEndKickoff
                ? flowMonthEndFallbackSummary(triggerMap, fallbackLang)
                : isTaxDeadlineCheck
                  ? flowTaxDeadlineFallbackSummary(triggerMap, fallbackLang)
                  : isPayableOverdueReview
                    ? flowPayableOverdueFallbackSummary(triggerMap, fallbackLang)
                    : isAdvanceOverdueReview
                      ? flowAdvanceOverdueFallbackSummary(triggerMap, fallbackLang)
                      : isOriginalFlagged
                      ? flowOriginalFlaggedFallbackSummary(triggerMap, fallbackLang)
                      : isBankBalanceMismatchReview
                        ? flowBankBalanceMismatchFallbackSummary(triggerMap, fallbackLang)
                        : isStockLowReview
                          ? flowStockLowFallbackSummary(triggerMap, fallbackLang)
                          : isFxRevaluationReview
                            ? flowFxRevaluationFallbackSummary(triggerMap, fallbackLang)
                            : isDepreciationDueReview
                              ? flowDepreciationDueFallbackSummary(triggerMap, fallbackLang)
                              : isRecurringSalesDueReview
                                ? flowRecurringSalesDueFallbackSummary(triggerMap, fallbackLang)
                                : isStockLotExpiringReview
                                  ? flowStockLotExpiringFallbackSummary(triggerMap, fallbackLang)
                                  : isFctUnassessedReview
                                    ? flowFctUnassessedFallbackSummary(triggerMap, fallbackLang)
                                    : isMissingInvoicesReview
                                      ? flowMissingInvoicesFallbackSummary(triggerMap, fallbackLang)
                                      : isDocumentRequestOverdueReview
                                        ? flowDocumentRequestOverdueFallbackSummary(triggerMap, fallbackLang)
                                        : isBalanceConfirmationDisputedReview
                                          ? flowBalanceConfirmationDisputedFallbackSummary(triggerMap, fallbackLang)
                                          : isEinvoiceNoticePendingReview
                                            ? flowEinvoiceNoticePendingFallbackSummary(triggerMap, fallbackLang)
                                            : isMisaAmisPushAttentionReview
                                              ? flowMisaAmisPushAttentionFallbackSummary(triggerMap, fallbackLang)
                                              : isBankFeedSyncAttentionReview
                                                ? flowBankFeedSyncAttentionFallbackSummary(triggerMap, fallbackLang)
                                                : isEinvoiceDraftHealthReview
                                                  ? flowEinvoiceDraftHealthFallbackSummary(triggerMap, fallbackLang)
                                                  : isStockCountDraftOverdueReview
                                                    ? flowStockCountDraftOverdueFallbackSummary(triggerMap, fallbackLang)
                                                    : isDisbursementBatchAttentionReview
                                                      ? flowDisbursementBatchAttentionFallbackSummary(triggerMap, fallbackLang)
                                                  : isSealCertExpiringReview
                                          ? flowSealCertExpiringFallbackSummary(triggerMap, fallbackLang)
                                          : isScheduledSendMissedReview
                                            ? flowScheduledSendMissedFallbackSummary(triggerMap, fallbackLang)
                                            : signStuckFallback
                                              ? truncateUtf8Bytes(signStuckFallback.body, 1500)
                                              : 'Ludy Flow deterministic fallback';
          const fallbackSubject = customFallbackSubject
            ? truncateUtf8Bytes(customFallbackSubject.value, 140)
            : signStuckFallback
              ? truncateUtf8Bytes(signStuckFallback.subject, 140)
              : 'Ludy Flow';
          const fallbackTainted =
            isBudgetAlert ||
            isMonthEndKickoff ||
            isTaxDeadlineCheck ||
            isPayableOverdueReview ||
            isAdvanceOverdueReview ||
            isOriginalFlagged ||
            isSignStuckViewedDraft ||
            isBankBalanceMismatchReview ||
            isStockLowReview ||
            isFxRevaluationReview ||
            isDepreciationDueReview ||
            isRecurringSalesDueReview ||
            isStockLotExpiringReview ||
            isFctUnassessedReview ||
            isMissingInvoicesReview ||
            isDocumentRequestOverdueReview ||
            isBalanceConfirmationDisputedReview ||
            isEinvoiceNoticePendingReview ||
            isMisaAmisPushAttentionReview ||
            isBankFeedSyncAttentionReview ||
            isEinvoiceDraftHealthReview ||
            isStockCountDraftOverdueReview ||
            isDisbursementBatchAttentionReview ||
            isSealCertExpiringReview ||
            isScheduledSendMissedReview
              ? Boolean(customFallback?.tainted || customFallbackSubject?.tainted)
              : true;
          const fallbackOutput: Record<string, unknown> =
            step.actionType === 'ai.classify'
              ? { label: 'other', urgency: 'normal', reason: fallbackText }
              : step.actionType === 'ai.summarize'
                ? { summary: fallbackText }
                : step.actionType === 'ai.draft'
                  ? { subject: fallbackSubject, body: fallbackText }
                  : { fields: {} };
          stepOutputs.set(step.id, new Map(Object.entries(fallbackOutput)));
          priorStepModes.set(step.id, 'ai_fallback');
          if (fallbackTainted) taintedStepIds.add(step.id);
          await insertStepRun({
            stepIndex,
            step,
            stepIdempotencyKey,
            riskTier: 'R0',
            executionMode: 'ai_fallback',
            status: 'succeeded',
            taintedOutput: fallbackTainted,
            targetCommand: null,
            proposalId: null,
            inputSummary: { actionType: step.actionType },
            outputSummary: fallbackOutput,
            errorCode: aiUnavailableCode,
          });
          nextStepIndex = stepIndex + 1;
          stepsExecutedCount += 1;
        } else if (mode === 'skip_step') {
          await insertStepRun({
            stepIndex,
            step,
            stepIdempotencyKey,
            riskTier: 'R0',
            executionMode: 'skipped',
            status: 'skipped',
            taintedOutput: false,
            targetCommand: null,
            proposalId: null,
            inputSummary: { actionType: step.actionType },
            outputSummary: {},
            errorCode: aiUnavailableCode,
          });
          nextStepIndex = stepIndex + 1;
          stepsExecutedCount += 1;
        } else {
          await insertStepRun({
            stepIndex,
            step,
            stepIdempotencyKey,
            riskTier: 'R0',
            executionMode: 'skipped',
            status: 'skipped',
            taintedOutput: false,
            targetCommand: null,
            proposalId: null,
            inputSummary: { actionType: step.actionType },
            outputSummary: {},
            errorCode: aiUnavailableCode,
          });
          stoppedEarly = true;
          nextStepIndex = stepIndex + 1;
          stepsExecutedCount += 1;
          break;
        }
        await ctx.trx
          .updateTable('ludy_kernel.automation_flow_run')
          .set({ next_step_index: nextStepIndex, updated_at: ctx.now })
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', runId)
          .execute();
        continue;
      }

      const runStepSafe = async <T>(
        invoke: () => Promise<
          | { status: 'ok'; value: T }
          | { status: 'refused'; refusal: { code: string } }
        >,
      ): Promise<
        | { status: 'ok'; value: T }
        | { status: 'refused'; refusal: { code: string } }
      > => {
        try {
          return await invoke();
        } catch (err) {
          if (err instanceof DomainError) {
            return { status: 'refused', refusal: { code: err.code } };
          }
          throw err;
        }
      };

      // Branch 2: Proposal-only tier (ALL R2/R3, non-internal side effects, or any command with an approval policy).
      const runtimeCmdInfo = ctx.command(step.actionType);
      const mustPropose =
        meta.mode === 'proposal' ||
        hasApprovalPolicy(step.actionType) ||
        (runtimeCmdInfo !== null && (runtimeCmdInfo.risk === 'R2' || runtimeCmdInfo.risk === 'R3'));

      if (mustPropose) {
        // Never allow confidential eSign/meeting triggers to propose drafts (even template-only steps
        // that interpolate {{trigger.envelope.id}}).
        if (step.actionType === SIGN_FLOW_DRAFT_COMMAND && hydrated.confidential) {
          hasFailure = true;
          lastErrorCode = 'SIGN_CONFIDENTIAL_FLOW_BLOCKED';
          await insertStepRun({
            stepIndex,
            step,
            stepIdempotencyKey,
            riskTier: meta.risk,
            executionMode: 'proposal_enqueued',
            status: 'refused',
            taintedOutput: true,
            targetCommand: step.actionType,
            proposalId: null,
            inputSummary: { command: step.actionType },
            outputSummary: {},
            errorCode: 'SIGN_CONFIDENTIAL_FLOW_BLOCKED',
          });
          break;
        }
        const rawProposalPayload = asRecord(step.config.payload ?? step.config);
        const resolved = resolveStepPayloadTemplates(rawProposalPayload, snapshot, taintedStepIds);
        const proposalPayload: Record<string, unknown> = { ...resolved.payload };
        if (
          step.actionType === 'kernel.conversation.reply_approved' &&
          proposalPayload.lastSeenSeq === undefined
        ) {
          let capturedSeq: number | null = null;
          const rawBody = typeof rawProposalPayload.body === 'string' ? rawProposalPayload.body : '';
          for (const match of rawBody.matchAll(/\{\{\s*steps\.([a-zA-Z0-9_-]+)\./g)) {
            const refStepId = match[1];
            if (!refStepId) continue;
            const candidate = stepOutputs.get(refStepId)?.get('sourceMessageSeq');
            if (typeof candidate === 'number' && Number.isInteger(candidate) && candidate > 0) {
              capturedSeq = candidate;
            }
          }
          if (capturedSeq === null) {
            for (const outMap of stepOutputs.values()) {
              const candidate = outMap.get('sourceMessageSeq');
              if (typeof candidate === 'number' && Number.isInteger(candidate) && candidate > 0) {
                capturedSeq = candidate;
              }
            }
          }
          if (capturedSeq === null) {
            const triggerSeq = triggerMap.get('conversation.messageSeq');
            if (typeof triggerSeq === 'number' && Number.isInteger(triggerSeq) && triggerSeq > 0) {
              capturedSeq = triggerSeq;
            }
          }
          if (capturedSeq !== null) {
            proposalPayload.lastSeenSeq = capturedSeq;
          }
        }
        const rawTitle =
          typeof step.config.title === 'string'
            ? resolveStepString(step.config.title, snapshot, taintedStepIds, 200)
            : null;
        if (
          flow.trigger_event === 'finance.recurring_expense.due' &&
          step.actionType === 'finance.voucher.record'
        ) {
          const trigTemplateId = triggerMap.get('recurring.templateId');
          const trigMonth = triggerMap.get('recurring.month');
          if (
            typeof trigTemplateId === 'string' &&
            trigTemplateId.length > 0 &&
            (proposalPayload.templateId === undefined || proposalPayload.templateId === '' || proposalPayload.templateId === null)
          ) {
            proposalPayload.templateId = trigTemplateId;
          }
          if (
            typeof trigMonth === 'string' &&
            trigMonth.length > 0 &&
            (proposalPayload.month === undefined || proposalPayload.month === '' || proposalPayload.month === null)
          ) {
            proposalPayload.month = trigMonth;
          }
        }
        const stepTainted = resolved.tainted || (rawTitle?.tainted ?? false) || taintedStepIds.size > 0;
        const entityFromConfig = isUuid(step.config.legalEntityId)
          ? step.config.legalEntityId
          : (flow.legal_entity_id ?? hydrated.recordEntityId);

        const attempt = await runStepSafe(() =>
          ctx.tryRun<{ proposalId: string; kind: string }>(
            'kernel.proposal.request_from_flow',
            {
              flowId: flow.id,
              flowRunId: runId,
              actingUserId,
              ...(resolvedTriggerActorUserId ? { triggerActorUserId: resolvedTriggerActorUserId } : {}),
              command: step.actionType,
              ...(rawTitle ? { title: rawTitle.value } : {}),
              payload: proposalPayload,
              legalEntityId: entityFromConfig,
              tainted: stepTainted,
            },
            { recover: (err) => err instanceof DomainError },
          ),
        );

        if (attempt.status === 'ok') {
          const stepOut = { proposalId: attempt.value.proposalId, kind: attempt.value.kind };
          stepOutputs.set(step.id, new Map(Object.entries(stepOut)));
          if (stepTainted) taintedStepIds.add(step.id);
          proposalsEnqueued.push(attempt.value.proposalId);
          hasWaitingApproval = true;
          const stepRunId = await insertStepRun({
            stepIndex,
            step,
            stepIdempotencyKey,
            riskTier: meta.risk,
            executionMode: 'proposal_enqueued',
            status: 'waiting_approval',
            taintedOutput: stepTainted,
            targetCommand: step.actionType,
            proposalId: attempt.value.proposalId,
            inputSummary: { command: step.actionType },
            outputSummary: stepOut,
            errorCode: null,
          });
          await recordEmittedSince(emittedBefore, stepRunId);
          nextStepIndex = stepIndex + 1;
          stepsExecutedCount += 1;
        } else {
          hasFailure = true;
          lastErrorCode = attempt.refusal.code;
          await insertStepRun({
            stepIndex,
            step,
            stepIdempotencyKey,
            riskTier: meta.risk,
            executionMode: 'proposal_enqueued',
            status: 'refused',
            taintedOutput: stepTainted,
            targetCommand: step.actionType,
            proposalId: null,
            inputSummary: { command: step.actionType },
            outputSummary: {},
            errorCode: attempt.refusal.code,
          });
          nextStepIndex = stepIndex + 1;
          break;
        }

        await ctx.trx
          .updateTable('ludy_kernel.automation_flow_run')
          .set({ next_step_index: nextStepIndex, updated_at: ctx.now })
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', runId)
          .execute();
        continue;
      }

      // Branch 3: Auto-run R0/R1 internal actions (explicit static command names only).
      let autoResult:
        | { ok: true; output: Record<string, unknown>; tainted: boolean }
        | { ok: false; errorCode: string };

      const recoverDomain = { recover: (err: unknown) => err instanceof DomainError };

      switch (step.actionType) {
        case 'projects.flow.create_project_from_template': {
          const isDisbursementBatchFlow =
            input.triggerEventType === 'finance.disbursement_batch.attention_needed';
          if (hydrated.confidential || hydrated.restrictedSource || isDisbursementBatchFlow) {
            const derivedSteps = computeTriggerDerivedStepIds(
              steps,
              stepIndex,
              priorStepModes,
              isDisbursementBatchFlow,
            );
            if (valueReferencesTriggerOrDerived([step.config.name, step.config.description], derivedSteps)) {
              autoResult = { ok: false, errorCode: 'PRIVATE_SOURCE_VISIBILITY_LEAK' };
              break;
            }
          }
          const templateId =
            typeof step.config.templateId === 'string' && step.config.templateId.trim().length > 0
              ? resolveStepString(step.config.templateId, snapshot, taintedStepIds, 64)
              : null;
          const builtinKey =
            typeof step.config.builtinKey === 'string' && step.config.builtinKey.trim().length > 0
              ? resolveStepString(step.config.builtinKey, snapshot, taintedStepIds, 64)
              : null;
          const name =
            typeof step.config.name === 'string' && step.config.name.trim().length > 0
              ? resolveStepString(step.config.name, snapshot, taintedStepIds, 200)
              : null;
          const desc =
            typeof step.config.description === 'string'
              ? resolveStepString(step.config.description, snapshot, taintedStepIds, 4000)
              : null;
          const hasValidTemplateId = templateId !== null && isUuid(templateId.value);
          const hasValidBuiltinKey = builtinKey !== null && builtinKey.value.trim().length > 0;
          if (!hasValidTemplateId && !hasValidBuiltinKey) {
            autoResult = { ok: false, errorCode: 'VALIDATION' };
            break;
          }
          const tainted =
            (templateId?.tainted ?? false) ||
            (builtinKey?.tainted ?? false) ||
            (name?.tainted ?? false) ||
            (desc?.tainted ?? false) ||
            taintedStepIds.size > 0;
          const res = await runStepSafe(() =>
            ctx.tryRun<Record<string, unknown>>(
              'projects.flow.create_project_from_template',
              {
                actingUserId,
                flowId: flow.id,
                flowRunId: runId,
                ...(hasValidTemplateId ? { templateId: templateId!.value } : {}),
                ...(hasValidBuiltinKey ? { builtinKey: builtinKey!.value } : {}),
                ...(name && name.value.trim().length > 0 ? { name: name.value } : {}),
                ...(desc ? { description: desc.value } : {}),
                ...(isUuid(step.config.ownerUserId) ? { ownerUserId: step.config.ownerUserId } : {}),
                ...(typeof step.config.startDate === 'string' ? { startDate: step.config.startDate } : {}),
                ...(typeof step.config.timeZone === 'string' ? { timeZone: step.config.timeZone } : {}),
                ...(step.config.language === 'vi' || step.config.language === 'en'
                  ? { language: step.config.language }
                  : {}),
                legalEntityId: flow.legal_entity_id ?? hydrated.recordEntityId,
                tainted,
              },
              recoverDomain,
            ),
          );
          autoResult =
            res.status === 'ok'
              ? { ok: true, output: res.value, tainted }
              : { ok: false, errorCode: res.refusal.code };
          break;
        }

        case 'projects.flow.create_task': {
          if (input.triggerEventType === 'finance.disbursement_batch.attention_needed') {
            const derivedSteps = computeTriggerDerivedStepIds(steps, stepIndex, priorStepModes, true);
            if (valueReferencesTriggerOrDerived([step.config.title, step.config.description], derivedSteps)) {
              autoResult = { ok: false, errorCode: 'PRIVATE_SOURCE_VISIBILITY_LEAK' };
              break;
            }
          }
          const projectId = resolveStepString(step.config.projectId, snapshot, taintedStepIds, 64);
          const title = resolveStepString(step.config.title, snapshot, taintedStepIds, 200);
          const desc =
            typeof step.config.description === 'string'
              ? resolveStepString(step.config.description, snapshot, taintedStepIds, 2000)
              : null;
          const dueRes =
            typeof step.config.due === 'string'
              ? resolveStepString(step.config.due, snapshot, taintedStepIds, 64)
              : null;
          const columnRes =
            typeof step.config.columnId === 'string'
              ? resolveStepString(step.config.columnId, snapshot, taintedStepIds, 64)
              : null;
          if (!isUuid(projectId.value) || title.value.trim().length === 0) {
            autoResult = { ok: false, errorCode: 'VALIDATION' };
            break;
          }
          const projectVisibilityOk = await projectAllowsRestrictedSource(
            ctx.trx,
            ctx.orgId,
            projectId.value,
            hydrated.restrictedSource,
            hydrated.confidential,
          );
          if (!projectVisibilityOk) {
            autoResult = { ok: false, errorCode: 'PRIVATE_SOURCE_PROJECT_LEAK' };
            break;
          }
          const validPriorities = new Set(['none', 'low', 'medium', 'high', 'urgent']);
          const validIssueTypes = new Set(['task', 'bug', 'feature', 'improvement']);
          const validStatuses = new Set(['todo', 'in_progress', 'waiting', 'in_review', 'done']);
          const invalidDue =
            (step.config.due !== undefined &&
              step.config.due !== null &&
              typeof step.config.due !== 'string') ||
            (dueRes !== null && !z.iso.datetime({ offset: true }).safeParse(dueRes.value).success);
          const invalidColumn =
            (step.config.columnId !== undefined && typeof step.config.columnId !== 'string') ||
            (columnRes !== null && !isUuid(columnRes.value));
          if (
            (step.config.priority !== undefined &&
              (typeof step.config.priority !== 'string' || !validPriorities.has(step.config.priority))) ||
            (step.config.issueType !== undefined &&
              (typeof step.config.issueType !== 'string' || !validIssueTypes.has(step.config.issueType))) ||
            (step.config.status !== undefined &&
              (typeof step.config.status !== 'string' || !validStatuses.has(step.config.status))) ||
            invalidDue ||
            invalidColumn
          ) {
            autoResult = { ok: false, errorCode: 'VALIDATION' };
            break;
          }
          const tainted =
            projectId.tainted ||
            title.tainted ||
            (desc?.tainted ?? false) ||
            (dueRes?.tainted ?? false) ||
            (columnRes?.tainted ?? false) ||
            taintedStepIds.size > 0;
          const res = await runStepSafe(() =>
            ctx.tryRun<Record<string, unknown>>(
              'projects.flow.create_task',
              {
                actingUserId,
                flowId: flow.id,
                flowRunId: runId,
                projectId: projectId.value,
                title: title.value,
                ...(desc ? { description: desc.value } : {}),
                ...(dueRes !== null ? { due: dueRes.value } : step.config.due === null ? { due: null } : {}),
                ...(typeof step.config.status === 'string' ? { status: step.config.status } : {}),
                ...(columnRes !== null ? { columnId: columnRes.value } : {}),
                ...(typeof step.config.priority === 'string' ? { priority: step.config.priority } : {}),
                ...(typeof step.config.issueType === 'string' ? { issueType: step.config.issueType } : {}),
                ...(isUuid(step.config.assigneePositionId)
                  ? { assigneePositionId: step.config.assigneePositionId }
                  : {}),
                ...(isUuid(step.config.cycleId) ? { cycleId: step.config.cycleId } : {}),
                legalEntityId: flow.legal_entity_id ?? hydrated.recordEntityId,
                tainted,
              },
              recoverDomain,
            ),
          );
          autoResult =
            res.status === 'ok'
              ? { ok: true, output: res.value, tainted }
              : { ok: false, errorCode: res.refusal.code };
          break;
        }

        case 'kernel.flow.create_task': {
          const isDisbursementBatchFlow =
            input.triggerEventType === 'finance.disbursement_batch.attention_needed';
          if (
            hydrated.confidential ||
            hydrated.restrictedSource ||
            isDisbursementBatchFlow
          ) {
            // Refuse org-visible standalone tasks that interpolate restricted or manager-only
            // trigger/derived fields (including ai_fallback summaries for disbursement batches),
            // while preserving static fallback notices (#13631, #14500).
            const derivedSteps = computeTriggerDerivedStepIds(
              steps,
              stepIndex,
              priorStepModes,
              isDisbursementBatchFlow,
            );
            if (valueReferencesTriggerOrDerived([step.config.title, step.config.description], derivedSteps)) {
              autoResult = { ok: false, errorCode: 'PRIVATE_SOURCE_VISIBILITY_LEAK' };
              break;
            }
          }
          const title = resolveStepString(step.config.title, snapshot, taintedStepIds, 200);
          const desc =
            typeof step.config.description === 'string'
              ? resolveStepString(step.config.description, snapshot, taintedStepIds, 2000)
              : null;
          if (title.value.trim().length === 0) {
            autoResult = { ok: false, errorCode: 'VALIDATION' };
            break;
          }
          const validStatuses = new Set(['todo', 'in_progress', 'waiting', 'in_review', 'done']);
          if (
            step.config.status !== undefined &&
            (typeof step.config.status !== 'string' || !validStatuses.has(step.config.status))
          ) {
            autoResult = { ok: false, errorCode: 'VALIDATION' };
            break;
          }
          const tainted = title.tainted || (desc?.tainted ?? false) || taintedStepIds.size > 0;
          let sourceRefObj =
            step.config.sourceRef && typeof step.config.sourceRef === 'object' && !Array.isArray(step.config.sourceRef)
              ? (step.config.sourceRef as Record<string, unknown>)
              : null;
          if (!sourceRefObj && input.triggerEventType === 'kernel.proposal.original_flagged') {
            const proposalId = triggerMap.get('original.proposalId');
            if (isUuid(proposalId)) {
              sourceRefObj = { type: 'kernel.proposal', id: proposalId };
            }
          }
          const res = await runStepSafe(() =>
            ctx.tryRun<Record<string, unknown>>(
              'kernel.flow.create_task',
              {
                actingUserId,
                ...(resolvedTriggerActorUserId ? { triggerActorUserId: resolvedTriggerActorUserId } : {}),
                flowId: flow.id,
                flowRunId: runId,
                title: title.value,
                ...(desc ? { description: desc.value } : {}),
                ...(isUuid(step.config.assigneePositionId)
                  ? { assigneePositionId: step.config.assigneePositionId }
                  : {}),
                ...(typeof step.config.due === 'string' ? { due: step.config.due } : {}),
                ...(typeof step.config.status === 'string' ? { status: step.config.status } : {}),
                ...(sourceRefObj ? { sourceRef: sourceRefObj } : {}),
                legalEntityId: flow.legal_entity_id ?? hydrated.recordEntityId,
                tainted,
              },
              recoverDomain,
            ),
          );
          autoResult =
            res.status === 'ok'
              ? { ok: true, output: res.value, tainted }
              : { ok: false, errorCode: res.refusal.code };
          break;
        }

        case 'crm.flow.move_deal': {
          const dealId = resolveStepString(
            step.config.dealId ?? '{{trigger.deal.id}}',
            snapshot,
            taintedStepIds,
            64,
          );
          const stageId = resolveStepString(step.config.stageId, snapshot, taintedStepIds, 64);
          if (!isUuid(dealId.value) || !isUuid(stageId.value)) {
            autoResult = { ok: false, errorCode: 'VALIDATION' };
            break;
          }
          const tainted = dealId.tainted || stageId.tainted;
          const res = await runStepSafe(() =>
            ctx.tryRun<Record<string, unknown>>(
              'crm.flow.move_deal',
              {
                actingUserId,
                flowId: flow.id,
                flowRunId: runId,
                dealId: dealId.value,
                stageId: stageId.value,
                ...(typeof step.config.lostReason === 'string' ? { lostReason: step.config.lostReason } : {}),
              },
              recoverDomain,
            ),
          );
          autoResult =
            res.status === 'ok'
              ? { ok: true, output: res.value, tainted }
              : { ok: false, errorCode: res.refusal.code };
          break;
        }

        case 'kernel.flow.assign_conversation': {
          const conversationId = resolveStepString(
            step.config.conversationId ?? '{{trigger.conversation.id}}',
            snapshot,
            taintedStepIds,
            64,
          );
          const assigneeUserId =
            step.config.assigneeUserId === null || step.config.assigneeUserId === undefined
              ? null
              : resolveStepString(step.config.assigneeUserId, snapshot, taintedStepIds, 64).value;
          if (!isUuid(conversationId.value) || (assigneeUserId !== null && assigneeUserId !== '' && !isUuid(assigneeUserId))) {
            autoResult = { ok: false, errorCode: 'VALIDATION' };
            break;
          }
          const tainted = conversationId.tainted;
          const res = await runStepSafe(() =>
            ctx.tryRun<Record<string, unknown>>(
              'kernel.flow.assign_conversation',
              {
                actingUserId,
                flowId: flow.id,
                flowRunId: runId,
                conversationId: conversationId.value,
                assigneeUserId: assigneeUserId || null,
              },
              recoverDomain,
            ),
          );
          autoResult =
            res.status === 'ok'
              ? { ok: true, output: res.value, tainted }
              : { ok: false, errorCode: res.refusal.code };
          break;
        }

        case 'kernel.flow.add_conversation_note': {
          const isDisbursementBatchFlow =
            input.triggerEventType === 'finance.disbursement_batch.attention_needed';
          if (hydrated.confidential || hydrated.restrictedSource || isDisbursementBatchFlow) {
            const derivedSteps = computeTriggerDerivedStepIds(
              steps,
              stepIndex,
              priorStepModes,
              isDisbursementBatchFlow,
            );
            if (valueReferencesTriggerOrDerived(step.config.body, derivedSteps)) {
              autoResult = { ok: false, errorCode: 'PRIVATE_SOURCE_VISIBILITY_LEAK' };
              break;
            }
          }
          const conversationId = resolveStepString(
            step.config.conversationId ?? '{{trigger.conversation.id}}',
            snapshot,
            taintedStepIds,
            64,
          );
          const body = resolveStepString(step.config.body, snapshot, taintedStepIds, 2000);
          if (!isUuid(conversationId.value) || body.value.trim().length === 0) {
            autoResult = { ok: false, errorCode: 'VALIDATION' };
            break;
          }
          const tainted = conversationId.tainted || body.tainted || taintedStepIds.size > 0;
          const res = await runStepSafe(() =>
            ctx.tryRun<Record<string, unknown>>(
              'kernel.flow.add_conversation_note',
              {
                actingUserId,
                flowId: flow.id,
                flowRunId: runId,
                conversationId: conversationId.value,
                body: body.value,
                tainted,
              },
              recoverDomain,
            ),
          );
          autoResult =
            res.status === 'ok'
              ? { ok: true, output: res.value, tainted }
              : { ok: false, errorCode: res.refusal.code };
          break;
        }

        case 'kernel.calendar.leave_block_add': {
          if (input.triggerEventType === 'finance.disbursement_batch.attention_needed') {
            const derivedSteps = computeTriggerDerivedStepIds(steps, stepIndex, priorStepModes, true);
            if (valueReferencesTriggerOrDerived(step.config.title, derivedSteps)) {
              autoResult = { ok: false, errorCode: 'PRIVATE_SOURCE_VISIBILITY_LEAK' };
              break;
            }
          }
          let employeeUserId =
            typeof step.config.userId === 'string'
              ? resolveStepString(step.config.userId, snapshot, taintedStepIds, 64).value
              : typeof step.config.employeeUserId === 'string'
                ? resolveStepString(step.config.employeeUserId, snapshot, taintedStepIds, 64).value
                : '';
          if (!isUuid(employeeUserId) && typeof hydrated.values['leave.employeeUserId'] === 'string') {
            employeeUserId = hydrated.values['leave.employeeUserId'] as string;
          }
          const rawStartOn =
            typeof step.config.startOn === 'string'
              ? resolveStepString(step.config.startOn, snapshot, taintedStepIds, 32).value
              : typeof hydrated.values['leave.startOn'] === 'string'
                ? (hydrated.values['leave.startOn'] as string)
                : '';
          const rawEndOn =
            typeof step.config.endOn === 'string'
              ? resolveStepString(step.config.endOn, snapshot, taintedStepIds, 32).value
              : typeof hydrated.values['leave.endOn'] === 'string'
                ? (hydrated.values['leave.endOn'] as string)
                : rawStartOn;
          const startsAt =
            typeof step.config.startsAt === 'string'
              ? resolveStepString(step.config.startsAt, snapshot, taintedStepIds, 64).value
              : /^\d{4}-\d{2}-\d{2}$/.test(rawStartOn)
                ? `${rawStartOn}T00:00:00+07:00`
                : rawStartOn;
          const endsAt =
            typeof step.config.endsAt === 'string'
              ? resolveStepString(step.config.endsAt, snapshot, taintedStepIds, 64).value
              : /^\d{4}-\d{2}-\d{2}$/.test(rawEndOn)
                ? `${rawEndOn}T23:59:59+07:00`
                : rawEndOn;
          const title = resolveStepString(
            step.config.title ?? 'Nghi phep (OOO)',
            snapshot,
            taintedStepIds,
            200,
          );
          if (
            !isUuid(employeeUserId) ||
            Number.isNaN(Date.parse(startsAt)) ||
            Number.isNaN(Date.parse(endsAt)) ||
            title.value.trim().length === 0
          ) {
            autoResult = { ok: false, errorCode: 'VALIDATION' };
            break;
          }
          const res = await runStepSafe(() =>
            ctx.tryRun<Record<string, unknown>>(
              'kernel.calendar.leave_block_add',
              {
                actingUserId,
                flowId: flow.id,
                flowRunId: runId,
                userId: employeeUserId,
                startsAt,
                endsAt,
                title: title.value,
                ...(typeof step.config.timeZone === 'string' ? { timeZone: step.config.timeZone } : {}),
                allDay: typeof step.config.allDay === 'boolean' ? step.config.allDay : true,
              },
              recoverDomain,
            ),
          );
          autoResult =
            res.status === 'ok'
              ? { ok: true, output: res.value, tainted: title.tainted }
              : { ok: false, errorCode: res.refusal.code };
          break;
        }

        case 'messenger.message.system_post': {
          if (input.triggerEventType === 'finance.disbursement_batch.attention_needed') {
            const derivedSteps = computeTriggerDerivedStepIds(steps, stepIndex, priorStepModes, true);
            if (valueReferencesTriggerOrDerived(step.config.body, derivedSteps)) {
              autoResult = { ok: false, errorCode: 'PRIVATE_SOURCE_VISIBILITY_LEAK' };
              break;
            }
          }
          const channelId = resolveStepString(step.config.channelId, snapshot, taintedStepIds, 64);
          const body = resolveStepString(step.config.body, snapshot, taintedStepIds, 2000);
          const tainted = channelId.tainted || body.tainted;
          if (!isUuid(channelId.value) || body.value.trim().length === 0) {
            autoResult = { ok: false, errorCode: 'VALIDATION' };
            break;
          }
          // Verify actingUserId is an active member of the target Messenger channel (prevents private-channel injection)
          // and load channel kind to enforce fail-closed source-visibility guards (#13631).
          const targetChannel = await ctx.trx
            .selectFrom('ludy_messenger.channel as c')
            .innerJoin('ludy_messenger.channel_member as cm', (join) =>
              join.onRef('cm.org_id', '=', 'c.org_id').onRef('cm.channel_id', '=', 'c.id'),
            )
            .select(['c.id', 'c.kind'])
            .where('c.org_id', '=', ctx.orgId)
            .where('c.id', '=', channelId.value)
            .where('cm.user_id', '=', actingUserId)
            .where('c.archived_at', 'is', null)
            .executeTakeFirst();
          if (!targetChannel) {
            autoResult = { ok: false, errorCode: 'CHANNEL_ACCESS_DENIED' };
            break;
          }
          const visibilityOk = await channelAllowsRestrictedSource(
            ctx.trx,
            ctx.orgId,
            targetChannel.id,
            targetChannel.kind,
            hydrated.restrictedSource,
            hydrated.confidential,
          );
          if (!visibilityOk) {
            autoResult = { ok: false, errorCode: 'PRIVATE_SOURCE_CHANNEL_LEAK' };
            break;
          }
          const res = await runStepSafe(() =>
            ctx.tryRun<{ message: { id: string }; deduplicated: boolean }>(
              'messenger.message.system_post',
              {
                channelId: channelId.value,
                body: body.value,
                clientIdempotencyKey: stepIdempotencyKey,
                ...(typeof step.config.objectType === 'string' ? { objectType: step.config.objectType } : {}),
                ...(isUuid(step.config.objectId) ? { objectId: step.config.objectId } : {}),
              },
              recoverDomain,
            ),
          );
          autoResult =
            res.status === 'ok'
              ? {
                  ok: true,
                  output: {
                    messageId: res.value.message.id,
                    channelId: channelId.value,
                  },
                  tainted,
                }
              : { ok: false, errorCode: res.refusal.code };
          break;
        }

        case 'kernel.notification.dispatch': {
          const rawUsers = Array.isArray(step.config.users)
            ? step.config.users.filter((u): u is string => isUuid(u))
            : await ownersAndAdmins(ctx);
          const kind =
            typeof step.config.kind === 'string' && /^[a-z]+\.[a-z0-9_]+$/.test(step.config.kind)
              ? step.config.kind
              : 'kernel.flow_notice';
          const detail: Record<string, string> = { flowId: flow.id, runId };
          let subject: { type: string; id: string } = { type: 'kernel.automation_flow', id: flow.id };
          if (input.triggerEventType === 'kernel.proposal.original_flagged') {
            const proposalId = triggerMap.get('original.proposalId');
            if (isUuid(proposalId)) {
              subject = { type: 'kernel.proposal', id: proposalId };
            }
            detail.trigger = 'kernel.proposal.original_flagged';
            detail.differs = triggerMap.get('original.differs') === true ? 'true' : 'false';
            const rawSig = triggerMap.get('original.signature');
            detail.signature =
              rawSig === 'verified' ? 'verified' : rawSig === 'unverified' ? 'unverified' : 'none';
          }
          if (input.triggerEventType === 'finance.expense_budget.threshold_crossed') {
            const cat = triggerMap.get('budget.category');
            const status = triggerMap.get('budget.status');
            const month = triggerMap.get('budget.month');
            const pct = triggerMap.get('budget.percentUsed');
            const threshold = triggerMap.get('budget.threshold');
            if (typeof cat === 'string' && FLOW_EXPENSE_BUDGET_CATEGORIES.has(cat)) {
              detail.category = cat;
            }
            if (status === 'warning' || status === 'over') {
              detail.status = status;
            }
            if (typeof month === 'string' && FLOW_PERIOD_YM_RE.test(month)) {
              detail.month = month;
            }
            if (typeof pct === 'number' && Number.isFinite(pct)) {
              detail.percentUsed = pct.toFixed(1);
            }
            if (typeof threshold === 'number' && Number.isFinite(threshold)) {
              detail.threshold = String(threshold);
            }
            // Surface only the dedicated budget-alert step's guarded AI output or custom fallback text
            // so unrelated earlier AI steps never overwrite the budget alert notice.
            for (const priorStep of steps) {
              const isBudgetAlertStep =
                priorStep.config.purpose === 'finance.budget_alert' ||
                priorStep.id === 'summarize_budget_alert';
              if (!isBudgetAlertStep) continue;
              const mode = priorStepModes.get(priorStep.id);
              const hasCustomFallback =
                typeof priorStep.config.fallbackText === 'string' &&
                priorStep.config.fallbackText.trim().length > 0;
              if (mode !== 'ai_executed' && !(mode === 'ai_fallback' && hasCustomFallback)) continue;
              const maybeSummary = stepOutputs.get(priorStep.id)?.get('summary');
              if (typeof maybeSummary === 'string' && maybeSummary.trim().length > 0) {
                detail.summary = maybeSummary.trim().slice(0, 480);
              }
            }
          }
          const sent = await notifyMembers(ctx, {
            kind,
            users: rawUsers,
            key: stepIdempotencyKey,
            subject,
            legalEntityId: flow.legal_entity_id ?? hydrated.recordEntityId,
            detail,
          });
          autoResult = { ok: true, output: { sent }, tainted: false };
          break;
        }

        default: {
          autoResult = { ok: false, errorCode: 'ACTION_NOT_ALLOWED' };
        }
      }

      if (autoResult.ok) {
        stepOutputs.set(step.id, new Map(Object.entries(autoResult.output)));
        if (autoResult.tainted) taintedStepIds.add(step.id);
        const stepRunId = await insertStepRun({
          stepIndex,
          step,
          stepIdempotencyKey,
          riskTier: meta.risk,
          executionMode: 'auto_executed',
          status: 'succeeded',
          taintedOutput: autoResult.tainted,
          targetCommand: step.actionType,
          proposalId: null,
          inputSummary: { command: step.actionType },
          outputSummary: autoResult.output,
          errorCode: null,
        });
        await recordEmittedSince(emittedBefore, stepRunId);
        nextStepIndex = stepIndex + 1;
        stepsExecutedCount += 1;
        await ctx.trx
          .updateTable('ludy_kernel.automation_flow_run')
          .set({ next_step_index: nextStepIndex, updated_at: ctx.now })
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', runId)
          .execute();
      } else {
        hasFailure = true;
        lastErrorCode = autoResult.errorCode;
        await insertStepRun({
          stepIndex,
          step,
          stepIdempotencyKey,
          riskTier: meta.risk,
          executionMode: 'auto_executed',
          status: 'refused',
          taintedOutput: false,
          targetCommand: step.actionType,
          proposalId: null,
          inputSummary: { command: step.actionType },
          outputSummary: {},
          errorCode: autoResult.errorCode,
        });
        nextStepIndex = stepIndex + 1;
        break;
      }
    }

    if (hasFailure) {
      // Expected privacy/eligibility guards refuse individual runs without tripping the operational
      // consecutive-failures circuit breaker (which would pause valid org-visible alerts, #13631).
      const nonCircuitBreakerCodes = new Set([
        'PRIVATE_SOURCE_CHANNEL_LEAK',
        'PRIVATE_SOURCE_PROJECT_LEAK',
        'PRIVATE_SOURCE_VISIBILITY_LEAK',
        'CUSTOMER_EMAIL_REQUIRED',
        'SIGN_CONFIDENTIAL_FLOW_BLOCKED',
        'SIGN_MULTIDOC_RENEWAL_REQUIRES_TEMPLATE',
        'RECURRING_ALREADY_GENERATED',
        'PERIOD_LOCKED',
      ]);
      if (!lastErrorCode || !nonCircuitBreakerCodes.has(lastErrorCode)) {
        const bumped = await ctx.trx
          .updateTable('ludy_kernel.automation_flow')
          .set({ consecutive_fails: sql<number>`consecutive_fails + 1`, updated_at: ctx.now })
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', flow.id)
          .returning('consecutive_fails')
          .executeTakeFirst();
        const nextFails = bumped?.consecutive_fails ?? flow.consecutive_fails + 1;
        if (nextFails >= FLOW_LIMITS.CIRCUIT_BREAKER_CONSECUTIVE_FAILS) {
          await autoPauseAndAlert(ctx, flow.id, runId, 'consecutive_failures');
        }
      }
      const status: FlowRunStatus = stepsExecutedCount > 0 || startStepIndex > 0 ? 'partial' : 'failed';
      return finalizeRun(status, lastErrorCode ?? 'STEP_FAILED', nextStepIndex, stepsExecutedCount);
    }

    await ctx.trx
      .updateTable('ludy_kernel.automation_flow')
      .set({ consecutive_fails: 0, updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', flow.id)
      .where('consecutive_fails', '>', 0)
      .execute();

    if (hasWaitingApproval) {
      return finalizeRun('waiting_approval', null, nextStepIndex, stepsExecutedCount);
    }
    if (stoppedEarly) {
      return finalizeRun(
        stepsExecutedCount > 1 || startStepIndex > 0 ? 'partial' : 'skipped',
        hydrated.confidential ? 'CONFIDENTIAL_AI_BLOCKED' : 'AI_OFF',
        nextStepIndex,
        stepsExecutedCount,
      );
    }
    return finalizeRun('succeeded', null, nextStepIndex, stepsExecutedCount);
  },
});

// --- Read-Only Queries ---

export const flowList = defineQuery({
  name: 'kernel.flow.list',
  input: zFlowListInput,
  access: ALL_ROLES,
  handler: async (ctx, input): Promise<FlowView[]> => {
    let q = ctx.trx
      .selectFrom('ludy_kernel.automation_flow')
      .selectAll()
      .where('org_id', '=', ctx.orgId);
    if (input.status) q = q.where('status', '=', input.status);
    else if (input.includeArchived === false) q = q.where('status', '!=', 'archived');
    if (input.triggerEvent) q = q.where('trigger_event', '=', input.triggerEvent);
    const rows = await q
      .orderBy('created_at', 'desc')
      .limit(input.limit ?? 50)
      .execute();
    const redact = ctx.role !== 'owner' && ctx.role !== 'admin';
    return rows.map((row) => mapFlowRow(row, redact));
  },
});

export const flowGet = defineQuery({
  name: 'kernel.flow.get',
  input: zFlowIdInput,
  access: ALL_ROLES,
  handler: async (ctx, input): Promise<FlowView> => {
    const row = await ctx.trx
      .selectFrom('ludy_kernel.automation_flow')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.flowId)
      .executeTakeFirst();
    if (!row) throw new DomainError('NOT_FOUND', 404, 'Flow not found');
    const redact = ctx.role !== 'owner' && ctx.role !== 'admin';
    return mapFlowRow(row, redact);
  },
});

export const flowRunsList = defineQuery({
  name: 'kernel.flow.runs.list',
  input: zFlowRunsListInput,
  access: ADMIN_ROLES,
  handler: async (ctx, input): Promise<FlowRunView[]> => {
    // Join automation_flow so le_scope on automation_flow governs run visibility too.
    let q = ctx.trx
      .selectFrom('ludy_kernel.automation_flow_run as r')
      .innerJoin('ludy_kernel.automation_flow as f', (join) =>
        join.onRef('f.org_id', '=', 'r.org_id').onRef('f.id', '=', 'r.flow_id'),
      )
      .select([
        'r.id',
        'r.flow_id',
        'r.flow_version',
        'r.trigger_event_id',
        'r.trigger_event_type',
        'r.idempotency_key',
        'r.causation_root_event_id',
        'r.causation_parent_run_id',
        'r.recursion_depth',
        'r.acting_user_id',
        'r.next_step_index',
        'r.status',
        'r.reason_code',
        'r.ai_tokens_in',
        'r.ai_tokens_out',
        'r.started_at',
        'r.updated_at',
        'r.finished_at',
        'f.legal_entity_id',
      ])
      .where('r.org_id', '=', ctx.orgId);
    if (input.flowId) q = q.where('r.flow_id', '=', input.flowId);
    if (input.status) q = q.where('r.status', '=', input.status);
    const runs = await q
      .orderBy('r.started_at', 'desc')
      .limit(input.limit ?? 30)
      .execute();

    if (runs.length === 0) return [];
    const { rows: scopeRows } = await sql<{ scope: string[] | null }>`
      SELECT ludy_kernel.ctx_le_scope() AS scope
    `.execute(ctx.trx);
    const scopeList = scopeRows[0]?.scope ?? [];
    const entityRestrictedReader = !scopeList.includes('*');
    const allowedEntitySet = new Set(scopeList.map((s) => s.toLowerCase()));
    const redactedRunIds = new Set<string>();
    if (entityRestrictedReader) {
      for (const r of runs) {
        if (r.legal_entity_id === null || !allowedEntitySet.has(r.legal_entity_id.toLowerCase())) {
          redactedRunIds.add(r.id);
        }
      }
    }
    const runIds = runs.map((r) => r.id);
    const stepRows = await ctx.trx
      .selectFrom('ludy_kernel.automation_flow_step_run')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('run_id', 'in', runIds)
      .orderBy('step_index', 'asc')
      .execute();
    const baseRedact = ctx.role !== 'owner' && ctx.role !== 'admin';
    const byRun = new Map<string, FlowStepRunView[]>();
    for (const s of stepRows) {
      const redactForRun = baseRedact || redactedRunIds.has(s.run_id);
      const list = byRun.get(s.run_id) ?? [];
      list.push(mapStepRunRow(s, redactForRun));
      byRun.set(s.run_id, list);
    }

    return runs.map((r) => ({
      id: r.id,
      flowId: r.flow_id,
      flowVersion: r.flow_version,
      triggerEventId: r.trigger_event_id,
      triggerEventType: r.trigger_event_type,
      idempotencyKey: r.idempotency_key,
      causationRootEventId: r.causation_root_event_id,
      causationParentRunId: r.causation_parent_run_id,
      recursionDepth: r.recursion_depth,
      actingUserId: r.acting_user_id,
      nextStepIndex: r.next_step_index,
      status: r.status as FlowRunStatus,
      reasonCode: r.reason_code,
      aiTokensIn: r.ai_tokens_in,
      aiTokensOut: r.ai_tokens_out,
      startedAt: toIso(r.started_at),
      updatedAt: toIso(r.updated_at),
      finishedAt: toIsoNullable(r.finished_at),
      steps: byRun.get(r.id) ?? [],
    }));
  },
});

async function loadDryRunSamples(
  ctx: QueryContext,
  triggerEvent: FlowTriggerEvent,
  limit: number,
  legalEntityId: string | null,
  allowedEntityIds: readonly string[] | '*',
  triggerConfig?: Readonly<Record<string, unknown>>,
  flowId?: string,
  conditions?: FlowConditions,
  explicitTriggerConfig = false,
): Promise<Array<{ recordId: string; values: Record<string, unknown>; summary: Record<string, unknown> }>> {
  const effectiveEntityIds: readonly string[] | null =
    legalEntityId !== null
      ? [legalEntityId]
      : allowedEntityIds === '*'
        ? null
        : allowedEntityIds;
  if (effectiveEntityIds !== null && effectiveEntityIds.length === 0) {
    return [];
  }

  switch (triggerEvent) {
    case 'crm.deal.won':
    case 'crm.deal.stage_changed':
    case 'crm.deal.stale': {
      // Deals do not carry a legal_entity_id column; fail closed for entity-scoped callers
      // or entity-scoped dry runs unless the deal is tied to a quote issued by an allowed entity.
      let q = ctx.trx
        .selectFrom('ludy_crm.deal as d')
        .leftJoin('ludy_crm.pipeline_stage as s', (join) =>
          join.onRef('s.org_id', '=', 'd.org_id').onRef('s.id', '=', 'd.stage_id'),
        )
        .leftJoin('ludy_kernel.party as p', (join) =>
          join.onRef('p.org_id', '=', 'd.org_id').onRef('p.id', '=', 'd.party_id'),
        )
        .select([
          'd.id',
          'd.amount',
          'd.currency',
          'd.stage_id',
          'd.owner_user_id',
          'd.party_id',
          's.kind as stage_kind',
          'p.kind as party_kind',
          'p.tax_code as party_tax_code',
        ])
        .where('d.org_id', '=', ctx.orgId);
      if (effectiveEntityIds !== null) {
        q = q.where((eb) =>
          eb.exists(
            eb
              .selectFrom('ludy_crm.quote as q')
              .select('q.id')
              .whereRef('q.org_id', '=', 'd.org_id')
              .whereRef('q.deal_id', '=', 'd.id')
              .where('q.issuer_entity_id', 'in', [...effectiveEntityIds]),
          ),
        );
      }
      const deals = await q.orderBy('d.created_at', 'desc').limit(limit).execute();
      return deals.map((d) => ({
        recordId: d.id,
        values: {
          'deal.id': d.id,
          'deal.amount': d.amount ?? '0',
          'deal.currency': d.currency ?? 'VND',
          'deal.stageId': d.stage_id,
          'deal.stageKind': d.stage_kind ?? null,
          'deal.ownerUserId': d.owner_user_id,
          'party.id': d.party_id,
          ...(d.party_kind ? { 'party.kind': d.party_kind } : {}),
          'party.hasTaxCode': Boolean(d.party_tax_code && d.party_tax_code.trim().length > 0),
        },
        summary: { dealId: d.id, amount: d.amount ?? '0', currency: d.currency ?? 'VND' },
      }));
    }

    case 'crm.quote.accepted': {
      let q = ctx.trx
        .selectFrom('ludy_crm.quote as q')
        .leftJoin('ludy_kernel.party as p', (join) =>
          join.onRef('p.org_id', '=', 'q.org_id').onRef('p.id', '=', 'q.party_id'),
        )
        .select([
          'q.id',
          'q.total',
          'q.currency',
          'q.deal_id',
          'q.party_id',
          'q.status',
          'p.kind as party_kind',
        ])
        .where('q.org_id', '=', ctx.orgId);
      if (effectiveEntityIds !== null) q = q.where('q.issuer_entity_id', 'in', [...effectiveEntityIds]);
      const quotes = await q.orderBy('q.created_at', 'desc').limit(limit).execute();
      return quotes.map((quote) => ({
        recordId: quote.id,
        values: {
          'quote.id': quote.id,
          'quote.total': quote.total,
          'quote.currency': quote.currency,
          'deal.id': quote.deal_id,
          'party.id': quote.party_id,
          ...(quote.party_kind ? { 'party.kind': quote.party_kind } : {}),
        },
        summary: { quoteId: quote.id, total: quote.total, status: quote.status },
      }));
    }

    case 'hr.leave.approved': {
      let q = ctx.trx
        .selectFrom('ludy_hr.leave_request')
        .select(['id', 'employee_id', 'days', 'kind', 'department_id', 'legal_entity_id'])
        .where('org_id', '=', ctx.orgId);
      if (effectiveEntityIds !== null) q = q.where('legal_entity_id', 'in', [...effectiveEntityIds]);
      const leaves = await q.orderBy('created_at', 'desc').limit(limit).execute();
      return leaves.map((l) => ({
        recordId: l.id,
        values: {
          'leave.id': l.id,
          'leave.employeeId': l.employee_id,
          'leave.daysCount': Number(l.days),
          'leave.kind': l.kind,
          'leave.departmentId': l.department_id,
          'leave.legalEntityId': l.legal_entity_id,
        },
        summary: { leaveId: l.id, kind: l.kind, days: Number(l.days) },
      }));
    }

    case 'hr.probation.ending_soon':
    case 'hr.contract.expiring_soon': {
      const kind = triggerEvent === 'hr.probation.ending_soon' ? 'probation' : 'contract';
      const defaultHorizon = kind === 'probation' ? 60 : 30;
      const horizonDays =
        typeof triggerConfig?.horizonDays === 'number' &&
        Number.isFinite(triggerConfig.horizonDays) &&
        triggerConfig.horizonDays >= 0
          ? Math.min(Math.floor(triggerConfig.horizonDays), 180)
          : defaultHorizon;
      const res = await ctx.query<HrFlowLifecycleCandidate[]>('hr.flow.lifecycle_candidates', {
        kind,
        ...(legalEntityId !== null ? { legalEntityId } : {}),
        horizonDays,
        limit,
      });
      if (res.status !== 'ok') return [];
      return res.value.map((row) =>
        kind === 'probation'
          ? {
              recordId: row.employeeId,
              values: {
                'probation.employeeId': row.employeeId,
                'probation.employmentId': row.employmentId,
                'probation.legalEntityId': row.legalEntityId,
                'probation.dueDate': row.dueDate,
                'probation.daysLeft': row.daysLeft,
                'probation.daysLeftBucket': row.daysLeftBucket,
                'probation.latestDecision': row.latestProbationDecision,
              },
              summary: {
                employeeId: row.employeeId,
                dueDate: row.dueDate,
                daysLeft: row.daysLeft,
                daysLeftBucket: row.daysLeftBucket,
              },
            }
          : {
              recordId: row.employeeId,
              values: {
                'contract.employeeId': row.employeeId,
                'contract.employmentId': row.employmentId,
                'contract.legalEntityId': row.legalEntityId,
                'contract.contractType': row.contractType,
                'contract.termMonths': row.termMonths,
                'contract.dueDate': row.dueDate,
                'contract.daysLeft': row.daysLeft,
                'contract.daysLeftBucket': row.daysLeftBucket,
                'contract.fixedTermSequence': row.fixedTermSequence,
                'contract.consecutiveFixedTermCount': row.consecutiveFixedTermCount,
                'contract.art20CapReached': row.art20CapReached,
              },
              summary: {
                employeeId: row.employeeId,
                dueDate: row.dueDate,
                daysLeft: row.daysLeft,
                daysLeftBucket: row.daysLeftBucket,
                fixedTermSequence: row.fixedTermSequence,
                art20CapReached: row.art20CapReached,
              },
            },
      );
    }

    case 'hr.journey.overdue': {
      // Defense-in-depth with RLS employee_journey_item_select: only human owner/admin may preview.
      if (ctx.actor.type !== 'user' || (ctx.role !== 'owner' && ctx.role !== 'admin')) {
        return [];
      }
      const minDaysOverdue =
        typeof triggerConfig?.minDaysOverdue === 'number' &&
        Number.isFinite(triggerConfig.minDaysOverdue) &&
        triggerConfig.minDaysOverdue >= 1
          ? Math.min(Math.floor(triggerConfig.minDaysOverdue), 89)
          : 1;
      const journeyKind =
        triggerConfig?.journeyKind === 'onboarding' || triggerConfig?.journeyKind === 'exit'
          ? triggerConfig.journeyKind
          : null;
      const todayIso = vietnamDateIso(new Date());
      const maxDueIso = addCalendarDays(todayIso, -minDaysOverdue);
      const minDueIso = addCalendarDays(todayIso, -89);
      let q = ctx.trx
        .selectFrom('ludy_hr.employee_journey_item as j')
        .innerJoin('ludy_hr.payroll_employee as e', (join) =>
          join
            .onRef('e.org_id', '=', 'j.org_id')
            .onRef('e.id', '=', 'j.employee_id')
            .onRef('e.legal_entity_id', '=', 'j.legal_entity_id'),
        )
        .select([
          'j.id',
          'j.legal_entity_id',
          'j.journey_kind',
          'j.milestone',
          'j.owner_role',
          'j.due_on',
        ])
        .where('j.org_id', '=', ctx.orgId)
        .where('e.org_id', '=', ctx.orgId)
        .where('j.status', '=', 'pending')
        .where('j.due_on', 'is not', null)
        .where('j.due_on', '<=', maxDueIso)
        .where('j.due_on', '>=', minDueIso)
        .where('j.is_sensitive', '=', false)
        .where('e.erased_at', 'is', null)
        .where((eb) =>
          eb.or([eb('j.journey_kind', '!=', 'exit'), eb('e.ended_on', 'is not', null)]),
        );
      if (effectiveEntityIds !== null) {
        q = q.where('j.legal_entity_id', 'in', [...effectiveEntityIds]);
      }
      if (journeyKind !== null) {
        q = q.where('j.journey_kind', '=', journeyKind);
      }
      const rows = await q.orderBy('j.due_on', 'asc').orderBy('j.id', 'asc').limit(limit).execute();
      return rows.map((row) => {
        const dueOn = normalizeSqlDateIso(row.due_on!);
        const daysOverdue = Math.max(1, daysBetweenIsoDates(dueOn, todayIso));
        const bucket = journeyDaysOverdueBucketOf(daysOverdue);
        return {
          recordId: row.id,
          values: {
            'journey.journeyItemId': row.id,
            'journey.legalEntityId': row.legal_entity_id,
            'journey.journeyKind': row.journey_kind,
            'journey.milestone': row.milestone,
            'journey.ownerRole': row.owner_role,
            'journey.daysOverdue': daysOverdue,
            'journey.bucket': bucket,
          },
          summary: {
            journeyKind: row.journey_kind,
            milestone: row.milestone,
            ownerRole: row.owner_role,
            daysOverdue,
            bucket,
          },
        };
      });
    }

    case 'hr.overtime.cap_warning': {
      // Defense-in-depth with RLS hr_overtime_request_select: only human owner/admin may preview.
      // Aggregates directly in PostgreSQL under the caller's RLS scope so large orgs never load
      // full-year OT rows into JS memory. Thresholds mirror modules/hr/src/overtime-caps.ts and
      // ludy_hr.flow_overtime_cap_snapshot (daily 720 min, monthly 40h/32h, annual 200h/300h at 80%).
      if (ctx.actor.type !== 'user' || (ctx.role !== 'owner' && ctx.role !== 'admin')) {
        return [];
      }
      if (effectiveEntityIds !== null && effectiveEntityIds.length === 0) {
        return [];
      }
      const { rows: appRows } = await sql<{ enabled: boolean }>`
        SELECT ludy_kernel.org_app_on(${ctx.orgId}::uuid, 'hr') AS enabled`.execute(ctx.trx);
      if (appRows[0]?.enabled !== true) return [];
      const tenantRow = await ctx.trx
        .selectFrom('ludy_kernel.tenant')
        .select(['hr_overtime_annual_cap_hours'])
        .where('org_id', '=', ctx.orgId)
        .executeTakeFirst();
      const annualCapHours: 200 | 300 = tenantRow?.hr_overtime_annual_cap_hours === 300 ? 300 : 200;
      const annualNearHours = annualCapHours === 300 ? 240 : 160;

      const todayIso = vietnamDateIso(new Date());
      const year = Number(todayIso.slice(0, 4));
      const month = Number(todayIso.slice(5, 7));
      const periodMonth = todayIso.slice(0, 7);
      const yearStart = `${year}-01-01`;
      const yearEnd = `${year}-12-31`;
      const monthStart = `${periodMonth}-01`;
      const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
      const monthEnd = `${periodMonth}-${String(lastDay).padStart(2, '0')}`;
      const entityClause =
        effectiveEntityIds === null
          ? sql`TRUE`
          : sql`o.legal_entity_id = ANY(${sql.val([...effectiveEntityIds])}::uuid[])`;

      const { rows } = await sql<HrOvertimeCapSnapshotRow>`
        WITH active_ot AS (
          SELECT
            o.legal_entity_id AS le_id,
            o.employee_id AS emp_id,
            o.work_date,
            o.month,
            o.hours::numeric AS hours
          FROM ludy_hr.overtime_request o
          INNER JOIN ludy_hr.payroll_employee e
            ON e.org_id = o.org_id
           AND e.id = o.employee_id
           AND e.legal_entity_id = o.legal_entity_id
          WHERE o.org_id = ${ctx.orgId}::uuid
            AND e.org_id = ${ctx.orgId}::uuid
            AND e.erased_at IS NULL
            AND o.status IN ('pending_l1', 'pending_final', 'approved')
            AND o.work_date >= ${yearStart}::date
            AND o.work_date <= ${yearEnd}::date
            AND ${entityClause}
        ),
        daily_ot AS (
          SELECT
            a.le_id,
            a.emp_id,
            a.work_date,
            SUM(a.hours)::numeric AS ot_hours
          FROM active_ot a
          WHERE a.month = ${periodMonth}
          GROUP BY a.le_id, a.emp_id, a.work_date
        ),
        daily_shift AS (
          SELECT
            sa.legal_entity_id AS le_id,
            sa.employee_id AS emp_id,
            sa.work_date,
            SUM(
              GREATEST(
                0,
                (CASE
                  WHEN st.crosses_midnight THEN 1440 - st.start_minute + st.end_minute
                  ELSE st.end_minute - st.start_minute
                END) - GREATEST(0, st.break_minutes)
              )
            )::numeric AS shift_minutes
          FROM ludy_hr.shift_assignment sa
          INNER JOIN ludy_hr.shift_template st
            ON st.org_id = sa.org_id
           AND st.legal_entity_id = sa.legal_entity_id
           AND st.id = sa.shift_template_id
          WHERE sa.org_id = ${ctx.orgId}::uuid
            AND sa.work_date >= ${monthStart}::date
            AND sa.work_date <= ${monthEnd}::date
            AND EXISTS (
              SELECT 1
              FROM daily_ot d
              WHERE d.le_id = sa.legal_entity_id
                AND d.emp_id = sa.employee_id
                AND d.work_date = sa.work_date
            )
          GROUP BY sa.legal_entity_id, sa.employee_id, sa.work_date
        ),
        emp_daily_over AS (
          SELECT DISTINCT d.le_id, d.emp_id
          FROM daily_ot d
          LEFT JOIN daily_shift s
            ON s.le_id = d.le_id
           AND s.emp_id = d.emp_id
           AND s.work_date = d.work_date
          WHERE (COALESCE(s.shift_minutes, 0::numeric) + (d.ot_hours * 60::numeric)) > 720::numeric
        ),
        emp_totals AS (
          SELECT
            a.le_id,
            a.emp_id,
            SUM(CASE WHEN a.month = ${periodMonth} THEN a.hours ELSE 0::numeric END)::numeric AS month_hours,
            SUM(a.hours)::numeric AS year_hours
          FROM active_ot a
          GROUP BY a.le_id, a.emp_id
        ),
        entity_counts AS (
          SELECT
            et.le_id,
            COUNT(*) FILTER (WHERE et.month_hours >= 32::numeric AND et.month_hours <= 40::numeric)::integer AS near_monthly_cnt,
            COUNT(*) FILTER (WHERE et.month_hours > 40::numeric)::integer AS over_monthly_cnt,
            COUNT(*) FILTER (WHERE et.year_hours >= ${annualNearHours}::numeric AND et.year_hours <= ${annualCapHours}::numeric)::integer AS near_annual_cnt,
            COUNT(*) FILTER (WHERE et.year_hours > ${annualCapHours}::numeric)::integer AS over_annual_cnt,
            COUNT(*) FILTER (WHERE edo.emp_id IS NOT NULL)::integer AS over_daily_cnt
          FROM emp_totals et
          LEFT JOIN emp_daily_over edo
            ON edo.le_id = et.le_id
           AND edo.emp_id = et.emp_id
          GROUP BY et.le_id
        )
        SELECT
          ec.le_id AS legal_entity_id,
          ${periodMonth}::text AS period_month,
          ${annualCapHours}::integer AS annual_cap_hours,
          ec.near_monthly_cnt AS near_monthly_count,
          ec.over_monthly_cnt AS over_monthly_count,
          ec.near_annual_cnt AS near_annual_count,
          ec.over_annual_cnt AS over_annual_count,
          ec.over_daily_cnt AS over_daily_12h_count,
          CASE
            WHEN ec.over_monthly_cnt > 0 OR ec.over_annual_cnt > 0 OR ec.over_daily_cnt > 0 THEN 'over'::text
            ELSE 'near'::text
          END AS bucket
        FROM entity_counts ec
        WHERE ec.near_monthly_cnt > 0
           OR ec.over_monthly_cnt > 0
           OR ec.near_annual_cnt > 0
           OR ec.over_annual_cnt > 0
           OR ec.over_daily_cnt > 0
        ORDER BY ec.le_id ASC
        LIMIT ${limit}
      `.execute(ctx.trx);

      return rows.map((row) => {
        const nearMonthlyCount = Math.max(0, Number(row.near_monthly_count));
        const overMonthlyCount = Math.max(0, Number(row.over_monthly_count));
        const nearAnnualCount = Math.max(0, Number(row.near_annual_count));
        const overAnnualCount = Math.max(0, Number(row.over_annual_count));
        const overDaily12hCount = Math.max(0, Number(row.over_daily_12h_count));
        const bucket =
          overtimeCapBucketOfCounts({
            nearMonthlyCount,
            overMonthlyCount,
            nearAnnualCount,
            overAnnualCount,
            overDaily12hCount,
          }) ?? 'near';
        return {
          recordId: row.legal_entity_id,
          values: {
            'overtime.legalEntityId': row.legal_entity_id,
            'overtime.periodMonth': row.period_month,
            'overtime.annualCapHours': annualCapHours,
            'overtime.nearMonthlyCount': nearMonthlyCount,
            'overtime.overMonthlyCount': overMonthlyCount,
            'overtime.nearAnnualCount': nearAnnualCount,
            'overtime.overAnnualCount': overAnnualCount,
            'overtime.overDaily12hCount': overDaily12hCount,
            'overtime.bucket': bucket,
          },
          summary: {
            periodMonth: row.period_month,
            bucket,
            ...(overMonthlyCount > 0 ? { overMonthlyCount } : {}),
            ...(nearMonthlyCount > 0 ? { nearMonthlyCount } : {}),
            ...(overAnnualCount > 0 ? { overAnnualCount } : {}),
            ...(nearAnnualCount > 0 ? { nearAnnualCount } : {}),
            ...(overDaily12hCount > 0 ? { overDaily12hCount } : {}),
            annualCapHours,
          },
        };
      });
    }

    case 'hr.shift.staffing_gap': {
      // Defense-in-depth with RLS on shift_staffing_target / shift_assignment: only human owner/admin may preview.
      // Aggregates directly in PostgreSQL under the caller's RLS scope (no definer bypass) matching
      // ludy_hr.flow_shift_staffing_gap_snapshot and loadBranchStaffingGaps(..., includeCandidates: false).
      if (ctx.actor.type !== 'user' || (ctx.role !== 'owner' && ctx.role !== 'admin')) {
        return [];
      }
      if (effectiveEntityIds !== null && effectiveEntityIds.length === 0) {
        return [];
      }
      const { rows: appRows } = await sql<{ enabled: boolean }>`
        SELECT ludy_kernel.org_app_on(${ctx.orgId}::uuid, 'hr') AS enabled`.execute(ctx.trx);
      if (appRows[0]?.enabled !== true) return [];
      const { dateFrom, dateTo } = shiftStaffingGapWeekWindow(vietnamDateIso(new Date()));
      const entityClause =
        effectiveEntityIds === null
          ? sql`TRUE`
          : sql`t.legal_entity_id = ANY(${sql.val([...effectiveEntityIds])}::uuid[])`;
      const assignEntityClause =
        effectiveEntityIds === null
          ? sql`TRUE`
          : sql`sa.legal_entity_id = ANY(${sql.val([...effectiveEntityIds])}::uuid[])`;
      const { rows } = await sql<HrShiftStaffingGapSnapshotRow>`
        WITH days AS (
          SELECT
            g.work_date::date AS work_date,
            EXTRACT(DOW FROM g.work_date)::smallint AS dow
          FROM pg_catalog.generate_series(${dateFrom}::timestamp, ${dateTo}::timestamp, INTERVAL '1 day') AS g(work_date)
        ),
        effective_targets AS (
          SELECT DISTINCT ON (
            d.work_date,
            t.legal_entity_id,
            t.work_location_id,
            t.department_id,
            t.shift_template_id
          )
            d.work_date,
            t.legal_entity_id AS le_id,
            t.work_location_id,
            t.department_id,
            t.shift_template_id,
            t.min_headcount,
            t.target_headcount
          FROM days d
          INNER JOIN ludy_hr.shift_staffing_target t
            ON t.org_id = ${ctx.orgId}::uuid
           AND t.archived_at IS NULL
           AND (t.day_of_week = d.dow OR t.day_of_week IS NULL)
           AND ${entityClause}
          INNER JOIN ludy_hr.shift_template st
            ON st.org_id = t.org_id
           AND st.legal_entity_id = t.legal_entity_id
           AND st.id = t.shift_template_id
           AND st.archived_at IS NULL
          ORDER BY
            d.work_date ASC,
            t.legal_entity_id ASC,
            t.work_location_id ASC NULLS FIRST,
            t.department_id ASC NULLS FIRST,
            t.shift_template_id ASC,
            (t.day_of_week IS NULL) ASC
        ),
        active_assign AS (
          SELECT
            sa.legal_entity_id AS le_id,
            sa.work_date,
            sa.shift_template_id,
            sa.work_location_id,
            sa.department_id
          FROM ludy_hr.shift_assignment sa
          INNER JOIN ludy_hr.payroll_employee e
            ON e.org_id = sa.org_id
           AND e.id = sa.employee_id
           AND e.legal_entity_id = sa.legal_entity_id
          WHERE sa.org_id = ${ctx.orgId}::uuid
            AND e.org_id = ${ctx.orgId}::uuid
            AND e.erased_at IS NULL
            AND sa.work_date >= ${dateFrom}::date
            AND sa.work_date <= ${dateTo}::date
            AND ${assignEntityClause}
        ),
        gap_rows AS (
          SELECT
            et.le_id,
            et.min_headcount,
            et.target_headcount,
            COUNT(aa.shift_template_id)::integer AS assigned_count
          FROM effective_targets et
          LEFT JOIN active_assign aa
            ON aa.le_id = et.le_id
           AND aa.work_date = et.work_date
           AND aa.shift_template_id = et.shift_template_id
           AND (et.work_location_id IS NULL OR aa.work_location_id = et.work_location_id)
           AND (et.department_id IS NULL OR aa.department_id = et.department_id)
          WHERE et.target_headcount > 0 OR et.min_headcount > 0
          GROUP BY
            et.work_date,
            et.le_id,
            et.work_location_id,
            et.department_id,
            et.shift_template_id,
            et.min_headcount,
            et.target_headcount
        ),
        entity_counts AS (
          SELECT
            gr.le_id,
            COUNT(*) FILTER (WHERE gr.assigned_count < gr.min_headcount)::integer AS critical_cnt,
            COUNT(*) FILTER (
              WHERE gr.assigned_count >= gr.min_headcount
                AND gr.assigned_count < gr.target_headcount
            )::integer AS warn_cnt
          FROM gap_rows gr
          WHERE gr.assigned_count < gr.target_headcount
          GROUP BY gr.le_id
        )
        SELECT
          ec.le_id AS legal_entity_id,
          ec.critical_cnt AS critical_count,
          ec.warn_cnt AS warn_count,
          (ec.critical_cnt + ec.warn_cnt)::integer AS total_gaps,
          CASE
            WHEN ec.critical_cnt > 0 THEN 'critical'::text
            ELSE 'warn'::text
          END AS bucket
        FROM entity_counts ec
        WHERE (ec.critical_cnt + ec.warn_cnt) > 0
        ORDER BY ec.le_id ASC
        LIMIT ${limit}
      `.execute(ctx.trx);

      return rows.map((row) => {
        const criticalCount = Math.max(0, Number(row.critical_count));
        const warnCount = Math.max(0, Number(row.warn_count));
        const totalGaps = criticalCount + warnCount;
        const bucket = shiftStaffingGapBucketOfCounts({ criticalCount, warnCount }) ?? 'warn';
        return {
          recordId: row.legal_entity_id,
          values: {
            'staffingGap.legalEntityId': row.legal_entity_id,
            'staffingGap.dateFrom': dateFrom,
            'staffingGap.dateTo': dateTo,
            'staffingGap.criticalCount': criticalCount,
            'staffingGap.warnCount': warnCount,
            'staffingGap.totalGaps': totalGaps,
            'staffingGap.bucket': bucket,
          },
          summary: {
            dateFrom,
            dateTo,
            bucket,
            criticalCount,
            warnCount,
            totalGaps,
          },
        };
      });
    }

    case 'hr.leave.carryover_expiring': {
      // Defense-in-depth with RLS on leave_carryover_entry / payroll_leave_entry: only human owner/admin may preview.
      // Aggregates directly in PostgreSQL under the caller's RLS scope (no definer bypass) matching
      // ludy_hr.flow_leave_carryover_expiring_snapshot and loadTakenDaysBeforeExpiryByEntry.
      if (ctx.actor.type !== 'user' || (ctx.role !== 'owner' && ctx.role !== 'admin')) {
        return [];
      }
      if (effectiveEntityIds !== null && effectiveEntityIds.length === 0) {
        return [];
      }
      const { rows: appRows } = await sql<{ enabled: boolean }>`
        SELECT ludy_kernel.org_app_on(${ctx.orgId}::uuid, 'hr') AS enabled`.execute(ctx.trx);
      if (appRows[0]?.enabled !== true) return [];
      const asOfDate = vietnamDateIso(new Date());
      const horizonDays = resolveLeaveCarryoverHorizonDays(triggerConfig);
      const entityClause =
        effectiveEntityIds === null
          ? sql`TRUE`
          : sql`lce.legal_entity_id = ANY(${sql.val([...effectiveEntityIds])}::uuid[])`;
      const { rows } = await sql<HrLeaveCarryoverExpiringSnapshotRow>`
        WITH committed_entries AS (
          SELECT
            lce.id,
            lce.legal_entity_id AS le_id,
            lce.employee_id,
            lce.to_year AS target_year,
            lce.carried_days::numeric AS carried_days,
            lce.expires_on,
            (pg_catalog.lpad(lce.to_year::text, 4, '0') || '-01') AS start_month,
            pg_catalog.to_char(lce.expires_on, 'YYYY-MM') AS end_month
          FROM ludy_hr.leave_carryover_entry lce
          INNER JOIN ludy_hr.payroll_employee e
            ON e.org_id = lce.org_id
           AND e.id = lce.employee_id
           AND e.legal_entity_id = lce.legal_entity_id
          WHERE lce.org_id = ${ctx.orgId}::uuid
            AND e.org_id = ${ctx.orgId}::uuid
            AND e.erased_at IS NULL
            AND e.status = 'active'
            AND lce.status = 'committed'
            AND lce.carried_days > 0
            AND lce.expires_on <= (${asOfDate}::date + ${horizonDays}::integer)
            AND ${entityClause}
        ),
        taken_q1 AS (
          SELECT
            ce.id,
            COALESCE(SUM(ple.days::numeric), 0::numeric) AS taken_days
          FROM committed_entries ce
          LEFT JOIN ludy_hr.payroll_leave_entry ple
            ON ple.org_id = ${ctx.orgId}::uuid
           AND ple.legal_entity_id = ce.le_id
           AND ple.employee_id = ce.employee_id
           AND ple.kind = 'annual_leave'
           AND ple.approved = true
           AND ple.month >= ce.start_month
           AND ple.month <= ce.end_month
          GROUP BY ce.id
        ),
        at_risk AS (
          SELECT
            ce.le_id,
            ce.target_year,
            ce.expires_on,
            (ce.expires_on < ${asOfDate}::date) AS is_overdue
          FROM committed_entries ce
          INNER JOIN taken_q1 tq
            ON tq.id = ce.id
          WHERE (
            pg_catalog.round(GREATEST(ce.carried_days, 0::numeric), 2)
            - pg_catalog.round(GREATEST(tq.taken_days, 0::numeric), 2)
          ) > 0::numeric
        ),
        grouped AS (
          SELECT
            ar.le_id,
            ar.target_year,
            ar.is_overdue,
            COUNT(*) FILTER (WHERE NOT ar.is_overdue)::integer AS expiring_soon_cnt,
            COUNT(*) FILTER (WHERE ar.is_overdue)::integer AS expired_unprocessed_cnt,
            MIN(ar.expires_on) AS earliest_exp
          FROM at_risk ar
          GROUP BY ar.le_id, ar.target_year, ar.is_overdue
        )
        SELECT
          g.le_id AS legal_entity_id,
          g.target_year AS to_year,
          g.expiring_soon_cnt AS expiring_soon_count,
          g.expired_unprocessed_cnt AS expired_unprocessed_count,
          (g.expiring_soon_cnt + g.expired_unprocessed_cnt)::integer AS total_at_risk_count,
          g.earliest_exp AS earliest_expiry_on,
          CASE
            WHEN g.is_overdue THEN 'overdue'::text
            WHEN (g.earliest_exp - ${asOfDate}::date) <= 7 THEN 'd7'::text
            WHEN (g.earliest_exp - ${asOfDate}::date) <= 14 THEN 'd14'::text
            ELSE 'd30'::text
          END AS bucket
        FROM grouped g
        WHERE (g.expiring_soon_cnt + g.expired_unprocessed_cnt) > 0
        ORDER BY g.le_id ASC, g.target_year ASC, g.is_overdue DESC
        LIMIT ${limit}
      `.execute(ctx.trx);

      return rows.map((row) => {
        const toYear = Number(row.to_year);
        const expiringSoonCount = Math.max(0, Number(row.expiring_soon_count));
        const expiredUnprocessedCount = Math.max(0, Number(row.expired_unprocessed_count));
        const totalAtRiskCount = expiringSoonCount + expiredUnprocessedCount;
        const earliestExpiryOn = normalizeSqlDateIso(row.earliest_expiry_on);
        const bucket =
          leaveCarryoverExpiryBucketOfCounts({
            asOfDate,
            earliestExpiryOn,
            expiredUnprocessedCount,
            expiringSoonCount,
          }) ?? 'd30';
        return {
          recordId: deterministicFlowUuid(
            `${ctx.orgId}:${row.legal_entity_id}:${toYear}:${bucket === 'overdue' ? 'overdue' : 'upcoming'}`,
          ),
          values: {
            'leaveCarryover.legalEntityId': row.legal_entity_id,
            'leaveCarryover.toYear': toYear,
            'leaveCarryover.expiringSoonCount': expiringSoonCount,
            'leaveCarryover.expiredUnprocessedCount': expiredUnprocessedCount,
            'leaveCarryover.totalAtRiskCount': totalAtRiskCount,
            'leaveCarryover.earliestExpiryOn': earliestExpiryOn,
            'leaveCarryover.bucket': bucket,
          },
          summary: {
            toYear,
            earliestExpiryOn,
            bucket,
            expiringSoonCount,
            expiredUnprocessedCount,
            totalAtRiskCount,
          },
        };
      });
    }

    case 'hr.compliance_doc.expiring_soon': {
      // Defense-in-depth with RLS on employee_certificate / employee_document: only human owner/admin may preview.
      // Aggregates directly in PostgreSQL under the caller's RLS scope (no definer bypass) matching
      // ludy_hr.flow_compliance_doc_expiring_snapshot, computeCertificateExpiryState, and computeDocumentExpiryState.
      if (ctx.actor.type !== 'user' || (ctx.role !== 'owner' && ctx.role !== 'admin')) {
        return [];
      }
      if (effectiveEntityIds !== null && effectiveEntityIds.length === 0) {
        return [];
      }
      const { rows: appRows } = await sql<{ enabled: boolean }>`
        SELECT ludy_kernel.org_app_on(${ctx.orgId}::uuid, 'hr') AS enabled`.execute(ctx.trx);
      if (appRows[0]?.enabled !== true) return [];
      const { asOfDate, localizationPack } = await resolveComplianceDocOrgContext(
        ctx.trx,
        ctx.orgId,
        new Date(),
      );
      const mandatoryKinds = mandatoryOnboardingDocumentKindsForPack(localizationPack);
      const horizonDays = resolveComplianceDocHorizonDays(triggerConfig);
      const entityClause =
        effectiveEntityIds === null
          ? sql`TRUE`
          : sql`e.legal_entity_id = ANY(${sql.val([...effectiveEntityIds])}::uuid[])`;
      const certEntityClause =
        effectiveEntityIds === null
          ? sql`TRUE`
          : sql`c.legal_entity_id = ANY(${sql.val([...effectiveEntityIds])}::uuid[])`;
      const docEntityClause =
        effectiveEntityIds === null
          ? sql`TRUE`
          : sql`d.legal_entity_id = ANY(${sql.val([...effectiveEntityIds])}::uuid[])`;
      const { rows } = await sql<HrComplianceDocExpiringSnapshotRow>`
        WITH active_employees AS (
          SELECT
            e.id,
            e.legal_entity_id AS le_id
          FROM ludy_hr.payroll_employee e
          WHERE e.org_id = ${ctx.orgId}::uuid
            AND e.erased_at IS NULL
            AND e.status = 'active'
            AND ${entityClause}
        ),
        mandatory_kinds AS (
          SELECT mk.document_kind
          FROM (
            VALUES
              ('cccd_id'::text),
              ('degree_certificate'::text),
              ('health_check'::text),
              ('tax_commitment_08'::text)
          ) AS mk(document_kind)
          WHERE mk.document_kind = ANY(${sql.val([...mandatoryKinds])}::text[])
        ),
        cert_counts AS (
          SELECT
            c.legal_entity_id AS le_id,
            COUNT(*) FILTER (WHERE c.expires_on < ${asOfDate}::date)::integer AS expired_cert_cnt,
            COUNT(*) FILTER (
              WHERE c.expires_on >= ${asOfDate}::date
                AND c.expires_on <= (${asOfDate}::date + ${horizonDays}::integer)
            )::integer AS expiring_cert_cnt
          FROM ludy_hr.employee_certificate c
          INNER JOIN active_employees e
            ON e.id = c.employee_id
           AND e.le_id = c.legal_entity_id
          WHERE c.org_id = ${ctx.orgId}::uuid
            AND c.status = 'valid'
            AND c.completion_status = 'completed'
            AND c.issued_on <= ${asOfDate}::date
            AND c.expires_on IS NOT NULL
            AND c.expires_on <= (${asOfDate}::date + ${horizonDays}::integer)
            AND ${certEntityClause}
          GROUP BY c.legal_entity_id
        ),
        doc_counts AS (
          SELECT
            d.legal_entity_id AS le_id,
            COUNT(*) FILTER (
              WHERE d.status = 'expired'
                 OR (d.status = 'valid' AND d.expires_on IS NOT NULL AND d.expires_on < ${asOfDate}::date)
            )::integer AS expired_doc_cnt,
            COUNT(*) FILTER (
              WHERE d.status = 'valid'
                AND d.expires_on IS NOT NULL
                AND d.expires_on >= ${asOfDate}::date
                AND d.expires_on <= (${asOfDate}::date + ${horizonDays}::integer)
            )::integer AS expiring_doc_cnt
          FROM ludy_hr.employee_document d
          INNER JOIN active_employees e
            ON e.id = d.employee_id
           AND e.le_id = d.legal_entity_id
          WHERE d.org_id = ${ctx.orgId}::uuid
            AND d.erased_at IS NULL
            AND d.status IN ('valid', 'expired')
            AND (
              d.status = 'expired'
              OR (
                d.status = 'valid'
                AND d.expires_on IS NOT NULL
                AND d.expires_on <= (${asOfDate}::date + ${horizonDays}::integer)
              )
            )
            AND ${docEntityClause}
            AND NOT (
              EXISTS (
                SELECT 1 FROM mandatory_kinds mk WHERE mk.document_kind = d.document_kind
              )
              AND EXISTS (
                SELECT 1
                  FROM ludy_hr.employee_document repl
                 WHERE repl.org_id = ${ctx.orgId}::uuid
                   AND repl.legal_entity_id = d.legal_entity_id
                   AND repl.employee_id = d.employee_id
                   AND repl.document_kind = d.document_kind
                   AND repl.id <> d.id
                   AND repl.erased_at IS NULL
                   AND repl.status = 'valid'
                    AND (
                     CASE
                       WHEN d.status = 'expired'
                         OR (d.status = 'valid' AND d.expires_on IS NOT NULL AND d.expires_on < ${asOfDate}::date)
                         THEN (repl.issued_on IS NULL OR repl.issued_on <= ${asOfDate}::date)
                          AND (repl.expires_on IS NULL OR repl.expires_on >= ${asOfDate}::date)
                       ELSE repl.expires_on IS NULL OR repl.expires_on > (${asOfDate}::date + ${horizonDays}::integer)
                     END
                   )
              )
            )
          GROUP BY d.legal_entity_id
        ),
        missing_mandatory_counts AS (
          SELECT
            e.le_id,
            COUNT(*)::integer AS missing_mandatory_doc_cnt
          FROM active_employees e
          CROSS JOIN mandatory_kinds mk
          WHERE NOT EXISTS (
            SELECT 1
              FROM ludy_hr.employee_document d
             WHERE d.org_id = ${ctx.orgId}::uuid
               AND d.legal_entity_id = e.le_id
               AND d.employee_id = e.id
               AND d.document_kind = mk.document_kind
               AND d.erased_at IS NULL
               AND d.status <> 'revoked'
          )
          GROUP BY e.le_id
        ),
        all_entities AS (
          SELECT cc.le_id FROM cert_counts cc
          UNION
          SELECT dc.le_id FROM doc_counts dc
          UNION
          SELECT mm.le_id FROM missing_mandatory_counts mm
        ),
        combined AS (
          SELECT
            ae.le_id,
            COALESCE(cc.expired_cert_cnt, 0)::integer AS expired_cert_cnt,
            COALESCE(cc.expiring_cert_cnt, 0)::integer AS expiring_cert_cnt,
            COALESCE(dc.expired_doc_cnt, 0)::integer AS expired_doc_cnt,
            COALESCE(dc.expiring_doc_cnt, 0)::integer AS expiring_doc_cnt,
            COALESCE(mm.missing_mandatory_doc_cnt, 0)::integer AS missing_mandatory_doc_cnt
          FROM all_entities ae
          LEFT JOIN cert_counts cc ON cc.le_id = ae.le_id
          LEFT JOIN doc_counts dc ON dc.le_id = ae.le_id
          LEFT JOIN missing_mandatory_counts mm ON mm.le_id = ae.le_id
        )
        SELECT
          cb.le_id AS legal_entity_id,
          cb.expired_cert_cnt AS expired_cert_count,
          cb.expiring_cert_cnt AS expiring_cert_count,
          cb.expired_doc_cnt AS expired_doc_count,
          cb.expiring_doc_cnt AS expiring_doc_count,
          cb.missing_mandatory_doc_cnt AS missing_mandatory_doc_count,
          CASE
            WHEN (cb.expired_cert_cnt + cb.expired_doc_cnt) > 0 THEN 'expired'::text
            WHEN (cb.expiring_cert_cnt + cb.expiring_doc_cnt) > 0 THEN 'expiring_soon'::text
            ELSE 'missing_mandatory'::text
          END AS bucket
        FROM combined cb
        WHERE (
          cb.expired_cert_cnt
          + cb.expiring_cert_cnt
          + cb.expired_doc_cnt
          + cb.expiring_doc_cnt
          + cb.missing_mandatory_doc_cnt
        ) > 0
        ORDER BY cb.le_id ASC
        LIMIT ${limit}
      `.execute(ctx.trx);

      return rows.map((row) => {
        const expiredCertCount = Math.max(0, Number(row.expired_cert_count));
        const expiringCertCount = Math.max(0, Number(row.expiring_cert_count));
        const expiredDocCount = Math.max(0, Number(row.expired_doc_count));
        const expiringDocCount = Math.max(0, Number(row.expiring_doc_count));
        const missingMandatoryDocCount = Math.max(0, Number(row.missing_mandatory_doc_count));
        const bucket =
          complianceDocExpiryBucketOfCounts({
            expiredCertCount,
            expiringCertCount,
            expiredDocCount,
            expiringDocCount,
            missingMandatoryDocCount,
          }) ?? 'missing_mandatory';
        return {
          recordId: deterministicFlowUuid(`${ctx.orgId}:compdoc:${row.legal_entity_id}:${bucket}`),
          values: {
            'complianceDoc.legalEntityId': row.legal_entity_id,
            'complianceDoc.expiredCertCount': expiredCertCount,
            'complianceDoc.expiringCertCount': expiringCertCount,
            'complianceDoc.expiredDocCount': expiredDocCount,
            'complianceDoc.expiringDocCount': expiringDocCount,
            'complianceDoc.missingMandatoryDocCount': missingMandatoryDocCount,
            'complianceDoc.bucket': bucket,
          },
          summary: {
            bucket,
            expiredCertCount,
            expiringCertCount,
            expiredDocCount,
            expiringDocCount,
            missingMandatoryDocCount,
          },
        };
      });
    }

    case 'finance.voucher.recorded': {
      let q = ctx.trx
        .selectFrom('ludy_finance.cash_voucher')
        .select(['id', 'voucher_type', 'amount', 'legal_entity_id'])
        .where('org_id', '=', ctx.orgId);
      if (effectiveEntityIds !== null) q = q.where('legal_entity_id', 'in', [...effectiveEntityIds]);
      const vouchers = await q.orderBy('created_at', 'desc').limit(limit).execute();
      return vouchers.map((v) => ({
        recordId: v.id,
        values: {
          'voucher.id': v.id,
          'voucher.type': v.voucher_type,
          'voucher.amount': v.amount,
          'voucher.legalEntityId': v.legal_entity_id,
        },
        summary: { voucherId: v.id, type: v.voucher_type, amount: v.amount },
      }));
    }

    case 'finance.bank.imported': {
      // Bound dry-run scan to the last 90 days on value_date so existing (org_id, legal_entity_id, value_date)
      // indexes stay effective instead of scanning full historical bank_line rows.
      const lookbackIso = vietnamDateIso(new Date(Date.now() - 90 * 86_400_000));
      let q = ctx.trx
        .selectFrom('ludy_finance.bank_line')
        .select([
          'import_id',
          'legal_entity_id',
          sql<number>`count(*)::int`.as('total_lines'),
          sql<number>`count(*) FILTER (WHERE ambiguous)::int`.as('ambiguous_lines'),
          sql<Date>`max(created_at)`.as('last_created_at'),
        ])
        .where('org_id', '=', ctx.orgId)
        .where('value_date', '>=', lookbackIso)
        .groupBy(['import_id', 'legal_entity_id']);
      if (effectiveEntityIds !== null) q = q.where('legal_entity_id', 'in', [...effectiveEntityIds]);
      const imports = await q
        .orderBy(sql`max(created_at)`, 'desc')
        .orderBy('import_id', 'desc')
        .limit(limit)
        .execute();
      return imports.map((r) => {
        const totalLines = Number(r.total_lines);
        const ambiguousCount = Number(r.ambiguous_lines);
        const needsReview = ambiguousCount > 0;
        return {
          recordId: r.import_id,
          values: {
            'bankImport.importId': r.import_id,
            'bankImport.legalEntityId': r.legal_entity_id,
            'bankImport.totalLines': totalLines,
            'bankImport.ambiguousCount': ambiguousCount,
            // bank_line does not persist a separate conflict boolean (both ambiguous and conflict rows store ambiguous = true).
            'bankImport.conflictCount': 0,
            'bankImport.hasConflicts': false,
            'bankImport.needsReview': needsReview,
          },
          summary: {
            importId: r.import_id,
            totalLines,
            ambiguousCount,
            needsReview,
          },
        };
      });
    }

    case 'finance.portal_list.recorded': {
      let q = ctx.trx
        .selectFrom('ludy_finance.portal_invoice_list')
        .select([
          'id',
          'legal_entity_id',
          'period',
          'direction',
          'status',
          'row_count',
          'skipped_count',
          'own_sales_count',
          'other_buyer_count',
        ])
        .where('org_id', '=', ctx.orgId)
        .where('removed_at', 'is', null)
        .where('status', 'in', ['done', 'failed']);
      if (effectiveEntityIds !== null) q = q.where('legal_entity_id', 'in', [...effectiveEntityIds]);
      const lists = await q
        .orderBy('recorded_at', 'desc')
        .orderBy('id', 'desc')
        .limit(limit)
        .execute();
      return lists.map((l) => {
        const direction = l.direction === 'sale' ? 'sale' : 'purchase';
        const status = l.status === 'failed' ? 'failed' : 'done';
        const rowCount = Math.max(0, Number(l.row_count ?? 0));
        const skippedCount = Math.max(0, Number(l.skipped_count ?? 0));
        const ownSalesCount = Math.max(0, Number(l.own_sales_count ?? 0));
        const otherBuyerCount = Math.max(0, Number(l.other_buyer_count ?? 0));
        const hasFailed = status === 'failed';
        const hasSkipped = skippedCount > 0;
        const hasOwnSales = ownSalesCount > 0;
        const hasOtherBuyer = otherBuyerCount > 0;
        const needsReview = hasFailed || hasSkipped || hasOwnSales || hasOtherBuyer;
        return {
          recordId: l.id,
          values: {
            'portalList.listId': l.id,
            'portalList.legalEntityId': l.legal_entity_id,
            'portalList.period': l.period,
            'portalList.direction': direction,
            'portalList.status': status,
            'portalList.rowCount': rowCount,
            'portalList.skippedCount': skippedCount,
            'portalList.ownSalesCount': ownSalesCount,
            'portalList.otherBuyerCount': otherBuyerCount,
            'portalList.hasFailed': hasFailed,
            'portalList.hasSkipped': hasSkipped,
            'portalList.hasOwnSales': hasOwnSales,
            'portalList.hasOtherBuyer': hasOtherBuyer,
            'portalList.needsReview': needsReview,
          },
          summary: {
            listId: l.id,
            period: l.period,
            direction,
            status,
            rowCount,
            skippedCount,
            needsReview,
          },
        };
      });
    }

    case 'kernel.proposal.original_flagged': {
      // Bound dry-run scan to the last 90 days and select closed status flags only (zero XML prose, filenames, or amounts).
      const lookbackSince = new Date(Date.now() - 90 * 86_400_000);
      let q = ctx.trx
        .selectFrom('ludy_kernel.extraction as x')
        .innerJoin('ludy_kernel.proposal as p', (join) =>
          join.onRef('p.org_id', '=', 'x.org_id').onRef('p.id', '=', 'x.original_of_proposal_id'),
        )
        .select([
          'x.file_id',
          'p.id as proposal_id',
          'p.legal_entity_id',
          'x.original_differs',
          sql<string | null>`x.result -> 'signature' ->> 'status'`.as('signature_status'),
        ])
        .where('x.org_id', '=', ctx.orgId)
        .where('x.original_of_proposal_id', 'is not', null)
        .where('x.status', '=', 'done')
        .where('x.created_at', '>=', lookbackSince)
        .where('p.status', '=', 'executed')
        .where((eb) =>
          eb.or([
            eb('x.original_differs', '=', true),
            eb(sql<string>`COALESCE(x.result -> 'signature' ->> 'status', '')`, '!=', 'verified'),
          ]),
        );
      if (effectiveEntityIds !== null) q = q.where('p.legal_entity_id', 'in', [...effectiveEntityIds]);
      const rows = await q
        .orderBy('x.created_at', 'desc')
        .orderBy('x.id', 'desc')
        .limit(limit)
        .execute();
      return rows.map((r) => {
        const differs = r.original_differs === true;
        const signature =
          r.signature_status === 'verified'
            ? 'verified'
            : r.signature_status === 'unverified'
              ? 'unverified'
              : 'none';
        return {
          recordId: r.proposal_id,
          values: {
            'original.proposalId': r.proposal_id,
            'original.fileId': r.file_id,
            'original.legalEntityId': r.legal_entity_id,
            'original.differs': differs,
            'original.signature': signature,
            'original.needsReview': true,
          },
          summary: {
            proposalId: r.proposal_id,
            fileId: r.file_id,
            differs,
            signature,
          },
        };
      });
    }

    case 'kernel.conversation.inbound_recorded': {
      // Conversations are org-level (no legal_entity_id); fail closed when scoped to specific legal entities.
      if (effectiveEntityIds !== null) return [];
      const convs = await ctx.trx
        .selectFrom('ludy_kernel.conversation as c')
        .leftJoin('ludy_kernel.channel_connection as cc', (join) =>
          join.onRef('cc.org_id', '=', 'c.org_id').onRef('cc.id', '=', 'c.channel_connection_id'),
        )
        .leftJoin('ludy_kernel.party as p', (join) =>
          join.onRef('p.org_id', '=', 'c.org_id').onRef('p.id', '=', 'c.party_id'),
        )
        .select([
          'c.id',
          'c.kind',
          'c.assignee_user_id',
          'c.party_id',
          'c.last_seq',
          'cc.provider as channel_provider',
          'p.kind as party_kind',
        ])
        .where('c.org_id', '=', ctx.orgId)
        .orderBy('c.created_at', 'desc')
        .limit(limit)
        .execute();
      return convs.map((c) => ({
        recordId: c.id,
        values: {
          'conversation.id': c.id,
          'conversation.kind': c.kind,
          ...(c.channel_provider ? { 'conversation.provider': c.channel_provider } : {}),
          'conversation.isUnassigned': c.assignee_user_id === null,
          'conversation.isFirstMessage': c.last_seq <= 1,
          'party.id': c.party_id,
          ...(c.party_kind ? { 'party.kind': c.party_kind } : {}),
        },
        summary: { conversationId: c.id, kind: c.kind },
      }));
    }

    case 'crm.booking.scheduled': {
      // Bookings are org-level (no legal_entity_id); fail closed when scoped to specific legal entities.
      if (effectiveEntityIds !== null) return [];
      const bookings = await ctx.trx
        .selectFrom('ludy_crm.booking as b')
        .innerJoin('ludy_crm.event_type as et', (join) =>
          join.onRef('et.org_id', '=', 'b.org_id').onRef('et.id', '=', 'b.event_type_id'),
        )
        .leftJoin('ludy_kernel.party as p', (join) =>
          join.onRef('p.org_id', '=', 'b.org_id').onRef('p.id', '=', 'b.party_id'),
        )
        .select([
          'b.id',
          'b.event_type_id',
          'b.deal_id',
          'b.party_id',
          'b.status',
          'b.starts_at',
          'et.host_user_id',
          'p.kind as party_kind',
        ])
        .where('b.org_id', '=', ctx.orgId)
        .where('b.status', '=', 'confirmed')
        .orderBy('b.created_at', 'desc')
        .orderBy('b.id', 'desc')
        .limit(limit)
        .execute();
      return bookings.map((b) => ({
        recordId: b.id,
        values: {
          'booking.id': b.id,
          'booking.eventTypeId': b.event_type_id,
          'booking.hostUserId': b.host_user_id,
          'booking.hasDeal': b.deal_id !== null,
          ...(b.party_id && b.party_kind
            ? { 'party.id': b.party_id, 'party.kind': b.party_kind }
            : {}),
        },
        summary: {
          bookingId: b.id,
          eventTypeId: b.event_type_id,
          status: b.status,
          startsAt: toIso(b.starts_at),
        },
      }));
    }

    case 'finance.payment_collection.received': {
      let q = ctx.trx
        .selectFrom('ludy_finance.payment_collection_webhook_event')
        .select([
          'id',
          'intent_id',
          'amount',
          'currency',
          'provider',
          'legal_entity_id',
          'proposal_id',
        ])
        .where('org_id', '=', ctx.orgId)
        .where('processing_status', '!=', 'ignored');
      if (effectiveEntityIds !== null) q = q.where('legal_entity_id', 'in', [...effectiveEntityIds]);
      const events = await q
        .orderBy('received_at', 'desc')
        .orderBy('id', 'desc')
        .limit(limit)
        .execute();
      return events.map((e) => ({
        recordId: e.id,
        values: {
          ...(e.intent_id ? { 'collection.intentId': e.intent_id } : {}),
          'collection.amount': e.amount,
          'collection.currency': e.currency,
          'collection.provider': e.provider,
          'collection.legalEntityId': e.legal_entity_id,
          'collection.hasExistingProposal': e.proposal_id !== null,
        },
        summary: {
          eventId: e.id,
          amount: e.amount,
          currency: e.currency,
          provider: e.provider,
        },
      }));
    }

    case 'projects.task.created': {
      // Join project_task and project as defense-in-depth with project_visibility and private_project_scope
      // RLS (current callers are ADMIN_ROLES, who bypass private project restrictions under ADR-0056).
      // Exclude sub-issues (parent_project_task_id IS NOT NULL), which emit projects.task.sub_issue.created
      // rather than projects.task.created, and allow org-level tasks (legal_entity_id IS NULL) matching
      // both ludy_kernel.task le_scope and runtime entityAllowed().
      let q = ctx.trx
        .selectFrom('ludy_kernel.task as t')
        .innerJoin('ludy_projects.project_task as pt', (join) =>
          join.onRef('pt.org_id', '=', 't.org_id').onRef('pt.task_id', '=', 't.id'),
        )
        .innerJoin('ludy_projects.project as p', (join) =>
          join.onRef('p.org_id', '=', 'pt.org_id').onRef('p.id', '=', 'pt.project_id'),
        )
        .leftJoin('ludy_kernel.position as pos', (join) =>
          join.onRef('pos.org_id', '=', 't.org_id').onRef('pos.id', '=', 't.assignee_position_id'),
        )
        .select([
          't.id',
          't.status',
          'pt.project_id',
          'pt.priority',
          'pt.issue_type',
          'pos.holder_user_id as assignee_user_id',
        ])
        .where('t.org_id', '=', ctx.orgId)
        .where('p.is_template', '=', false)
        .where('pt.parent_project_task_id', 'is', null);
      if (effectiveEntityIds !== null) {
        q = q.where((eb) =>
          eb.or([
            eb('t.legal_entity_id', 'is', null),
            eb('t.legal_entity_id', 'in', [...effectiveEntityIds]),
          ]),
        );
      }
      const tasks = await q
        .orderBy('pt.created_at', 'desc')
        .orderBy('t.id', 'desc')
        .limit(limit)
        .execute();
      return tasks.map((t) => ({
        recordId: t.id,
        values: {
          'task.id': t.id,
          'task.projectId': t.project_id,
          'task.priority': t.priority,
          'task.issueType': t.issue_type,
          'task.status': t.status,
          ...(t.assignee_user_id ? { 'task.assigneeUserId': t.assignee_user_id } : {}),
        },
        summary: {
          taskId: t.id,
          projectId: t.project_id,
          priority: t.priority,
          status: t.status,
        },
      }));
    }

    case 'sign.obligation.renewal_due': {
      // eSign envelopes have no legal_entity_id column; fail closed for entity-scoped callers or
      // dry runs (matching crm.booking.scheduled and sign_ops_pulse) so org-wide renewals never leak.
      if (effectiveEntityIds !== null) {
        return [];
      }
      const { rows } = await sql<{
        id: string;
        envelope_id: string;
        expiry_date_iso: string;
        days_left: number;
        auto_renew: boolean;
        renewal_notice_days: number | null;
        source_kind: string;
        is_multi_document: boolean;
      }>`
        SELECT
          o.id,
          o.envelope_id,
          pg_catalog.to_char(o.expiry_date, 'YYYY-MM-DD') AS expiry_date_iso,
          (o.expiry_date - (pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date)::int AS days_left,
          o.auto_renew,
          o.renewal_notice_days,
          e.source_kind,
          (
            SELECT pg_catalog.count(*) > 1
            FROM ludy_sign.envelope_document ed
            WHERE ed.org_id = o.org_id AND ed.envelope_id = o.envelope_id
          ) AS is_multi_document
        FROM ludy_sign.envelope_obligation o
        JOIN ludy_sign.envelope e
          ON e.org_id = o.org_id AND e.id = o.envelope_id
        WHERE o.org_id = ${ctx.orgId}::uuid
          AND ludy_kernel.org_app_on(o.org_id, 'sign')
          AND o.status = 'confirmed'
          AND o.superseded_by_envelope_id IS NULL
          AND o.expiry_date IS NOT NULL
          AND o.expiry_date >= (pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date
          AND o.expiry_date <= (pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date + 30
          AND e.status = 'completed'
          AND e.source_kind = ANY(${sql.val([...SIGN_FLOW_ALLOWED_SOURCE_KINDS])}::text[])
          AND e.source_kind NOT IN ('hr_contract', 'meeting_minutes')
          AND e.retained_org_visible IS DISTINCT FROM false
        ORDER BY o.expiry_date ASC, o.id ASC
        LIMIT ${limit}`.execute(ctx.trx);
      return rows.map((r) => {
        const daysUntilRenewal = Math.max(0, r.days_left);
        const bucket = daysUntilRenewal <= 7 ? 'd7' : daysUntilRenewal <= 14 ? 'd14' : 'd30';
        return {
          recordId: r.id,
          values: {
            'obligation.id': r.id,
            'obligation.expiryDate': r.expiry_date_iso,
            'obligation.daysUntilRenewal': daysUntilRenewal,
            'obligation.bucket': bucket,
            'obligation.autoRenew': r.auto_renew === true,
            ...(typeof r.renewal_notice_days === 'number'
              ? { 'obligation.renewalNoticeDays': r.renewal_notice_days }
              : {}),
            'envelope.id': r.envelope_id,
            'envelope.sourceKind': r.source_kind,
            'envelope.confidential': false,
            'envelope.isMultiDocument': r.is_multi_document === true,
          },
          summary: {
            obligationId: r.id,
            envelopeId: r.envelope_id,
            expiryDate: r.expiry_date_iso,
            daysUntilRenewal,
            bucket,
            sourceKind: r.source_kind,
            isMultiDocument: r.is_multi_document === true,
          },
        };
      });
    }

    case 'sign.installment.due': {
      // eSign envelopes have no legal_entity_id column; fail closed for entity-scoped callers or
      // dry runs (matching sign.obligation.renewal_due and sign_ops_pulse).
      if (effectiveEntityIds !== null) {
        return [];
      }
      const withinDays =
        typeof triggerConfig?.withinDays === 'number' &&
        Number.isFinite(triggerConfig.withinDays) &&
        triggerConfig.withinDays >= 0
          ? Math.min(Math.floor(triggerConfig.withinDays), 30)
          : 7;
      const { rows } = await sql<{
        id: string;
        envelope_id: string;
        seq: number;
        amount: string;
        currency: string;
        due_date_iso: string;
        days_until_due: number;
        source_kind: string;
        envelope_status: string;
      }>`
        SELECT
          ei.id,
          ei.envelope_id,
          ei.seq,
          ei.amount::text AS amount,
          ei.currency,
          pg_catalog.to_char(ei.due_date, 'YYYY-MM-DD') AS due_date_iso,
          (ei.due_date - (pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date)::int AS days_until_due,
          e.source_kind,
          e.status AS envelope_status
        FROM ludy_sign.envelope_installment ei
        JOIN ludy_sign.envelope e
          ON e.org_id = ei.org_id AND e.id = ei.envelope_id
        WHERE ei.org_id = ${ctx.orgId}::uuid
          AND ludy_kernel.org_app_on(ei.org_id, 'sign')
          AND ei.status = 'pending'
          AND ei.due_date IS NOT NULL
          AND ei.due_date <= (pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date + ${withinDays}::int
          AND e.status IN ('sent', 'in_progress', 'completed')
          AND e.source_kind = ANY(${sql.val([...SIGN_FLOW_ALLOWED_SOURCE_KINDS])}::text[])
          AND e.source_kind NOT IN ('hr_contract', 'meeting_minutes')
          AND e.retained_org_visible IS DISTINCT FROM false
        ORDER BY ei.due_date ASC, ei.seq ASC, ei.id ASC
        LIMIT ${limit}`.execute(ctx.trx);
      return rows.map((r) => {
        const amount = formatSignInstallmentAmount(r.amount);
        const currency = r.currency || 'VND';
        const overdueDays = Math.max(0, -r.days_until_due);
        const bucket = signInstallmentBucketOf(r.days_until_due);
        return {
          recordId: r.id,
          values: {
            'installment.id': r.id,
            'installment.seq': r.seq,
            'installment.amount': amount,
            'installment.currency': currency,
            'installment.dueDate': r.due_date_iso,
            'installment.daysUntilDue': r.days_until_due,
            'installment.overdueDays': overdueDays,
            'installment.bucket': bucket,
            'envelope.id': r.envelope_id,
            'envelope.sourceKind': r.source_kind,
            'envelope.status': r.envelope_status,
            'envelope.confidential': false,
          },
          summary: {
            installmentId: r.id,
            envelopeId: r.envelope_id,
            seq: r.seq,
            amount,
            currency,
            dueDate: r.due_date_iso,
            daysUntilDue: r.days_until_due,
            overdueDays,
            bucket,
            sourceKind: r.source_kind,
          },
        };
      });
    }

    case 'sign.envelope.expiring_soon': {
      // eSign envelopes have no legal_entity_id column; fail closed for entity-scoped callers or
      // dry runs (matching sign.installment.due and sign_ops_pulse).
      if (effectiveEntityIds !== null) {
        return [];
      }
      const withinDays =
        typeof triggerConfig?.withinDays === 'number' &&
        Number.isFinite(triggerConfig.withinDays) &&
        triggerConfig.withinDays >= 1
          ? Math.min(Math.floor(triggerConfig.withinDays), 30)
          : 3;
      const horizon = new Date(Date.now() + withinDays * 86_400_000);
      const { rows } = await sql<{
        id: string;
        expires_at: Date;
        source_kind: string;
      }>`
        SELECT e.id, e.expires_at, e.source_kind
        FROM ludy_sign.envelope e
        WHERE e.org_id = ${ctx.orgId}::uuid
          AND ludy_kernel.org_app_on(e.org_id, 'sign')
          AND e.status IN ('sent', 'in_progress')
          AND e.expires_at IS NOT NULL
          AND e.expires_at > pg_catalog.now()
          AND e.expires_at <= ${horizon}::timestamptz
          AND e.source_kind NOT IN ('hr_contract', 'meeting_minutes')
          AND e.retained_org_visible IS DISTINCT FROM false
        ORDER BY e.expires_at ASC, e.id ASC
        LIMIT ${limit}`.execute(ctx.trx);
      return rows.map((r) => {
        const daysUntilExpiry = Math.max(
          0,
          Math.ceil((new Date(r.expires_at).getTime() - Date.now()) / 86_400_000),
        );
        return {
          recordId: r.id,
          values: {
            'envelope.id': r.id,
            'envelope.sourceKind': r.source_kind,
            'envelope.confidential': false,
            'envelope.daysUntilExpiry': daysUntilExpiry,
          },
          summary: {
            envelopeId: r.id,
            sourceKind: r.source_kind,
            daysUntilExpiry,
          },
        };
      });
    }

    case 'sign.envelope.attention_needed': {
      // eSign envelopes have no legal_entity_id column; fail closed for entity-scoped callers or
      // dry runs (matching sign.envelope.expiring_soon and sign_ops_pulse).
      if (effectiveEntityIds !== null) {
        return [];
      }
      const { rows: appRows } = await sql<{ enabled: boolean }>`
        SELECT ludy_kernel.org_app_on(${ctx.orgId}::uuid, 'sign') AS enabled`.execute(ctx.trx);
      if (!appRows[0]?.enabled) {
        return [];
      }
      let templateKey: string | null = null;
      if (flowId) {
        const flowRow = await ctx.trx
          .selectFrom('ludy_kernel.automation_flow')
          .select(['template_key'])
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', flowId)
          .executeTakeFirst();
        templateKey = flowRow?.template_key ?? null;
      }
      const allowedReasons = resolveSignAttentionAllowedReasons(
        conditions ?? { combinator: 'and', rules: [] },
        templateKey,
      );
      if (allowedReasons.length === 0) {
        return [];
      }
      const lookbackDays =
        typeof triggerConfig?.lookbackDays === 'number' &&
        Number.isFinite(triggerConfig.lookbackDays) &&
        triggerConfig.lookbackDays >= 1
          ? Math.min(Math.floor(triggerConfig.lookbackDays), 90)
          : 14;
      const nowMs = Date.now();
      const cutoff = new Date(nowMs - lookbackDays * 86_400_000);
      const stuckCutoff = new Date(nowMs - SIGN_STUCK_VIEWED_MS);
      const { rows } = await sql<{
        id: string;
        source_kind: string;
        reason: SignAttentionReason;
        open_cr_count: number;
        event_at: Date;
        bucket: string;
      }>`
        SELECT
          el.id,
          el.source_kind,
          el.reason,
          el.open_cr_count,
          el.event_at,
          el.bucket
        FROM (
          SELECT
            e.id,
            e.source_kind,
            'declined'::text AS reason,
            0::int AS open_cr_count,
            COALESCE(e.declined_at, e.updated_at) AS event_at,
            pg_catalog.to_char(COALESCE(e.declined_at, e.updated_at) AT TIME ZONE 'UTC', 'YYYYMMDD') AS bucket
          FROM ludy_sign.envelope e
          WHERE e.org_id = ${ctx.orgId}::uuid
            AND e.status = 'declined'
            AND e.decline_acknowledged_at IS NULL
            AND COALESCE(e.declined_at, e.updated_at) >= ${cutoff}::timestamptz
            AND e.source_kind NOT IN ('hr_contract', 'meeting_minutes')
            AND e.retained_org_visible IS DISTINCT FROM false
          UNION ALL
          SELECT
            e.id,
            e.source_kind,
            'change_request_open'::text AS reason,
            cr.cnt AS open_cr_count,
            cr.latest_created_at AS event_at,
            pg_catalog.to_char(cr.latest_created_at AT TIME ZONE 'UTC', 'YYYYMMDDHH24MISSMS') AS bucket
          FROM (
            SELECT
              ecr.org_id,
              ecr.envelope_id,
              pg_catalog.count(*) FILTER (WHERE ecr.status = 'open')::int AS cnt,
              pg_catalog.max(ecr.created_at) AS latest_created_at
            FROM ludy_sign.envelope_change_request ecr
            WHERE ecr.org_id = ${ctx.orgId}::uuid
            GROUP BY ecr.org_id, ecr.envelope_id
            HAVING pg_catalog.count(*) FILTER (WHERE ecr.status = 'open') > 0
          ) cr
          JOIN ludy_sign.envelope e
            ON e.org_id = cr.org_id AND e.id = cr.envelope_id
          WHERE e.org_id = ${ctx.orgId}::uuid
            AND e.status IN ('sent', 'in_progress')
            AND e.source_kind NOT IN ('hr_contract', 'meeting_minutes')
            AND e.retained_org_visible IS DISTINCT FROM false
          UNION ALL
          SELECT
            e.id,
            e.source_kind,
            'stuck_viewed'::text AS reason,
            0::int AS open_cr_count,
            sv.oldest_viewed_at AS event_at,
            pg_catalog.to_char(sv.oldest_viewed_at AT TIME ZONE 'UTC', 'YYYYMMDD') AS bucket
          FROM (
            SELECT
              st.org_id,
              st.envelope_id,
              pg_catalog.min(st.viewed_at) AS oldest_viewed_at
            FROM ludy_sign.signer st
            WHERE st.org_id = ${ctx.orgId}::uuid
              AND st.signer_role != 'cc'
              AND st.status = 'viewed'
              AND st.viewed_at IS NOT NULL
              AND st.viewed_at <= ${stuckCutoff}::timestamptz
            GROUP BY st.org_id, st.envelope_id
          ) sv
          JOIN ludy_sign.envelope e
            ON e.org_id = sv.org_id AND e.id = sv.envelope_id
          WHERE e.org_id = ${ctx.orgId}::uuid
            AND e.status IN ('sent', 'in_progress')
            AND e.source_kind NOT IN ('hr_contract', 'meeting_minutes')
            AND e.retained_org_visible IS DISTINCT FROM false
        ) el
        WHERE el.reason = ANY(${sql.val(allowedReasons)}::text[])
        ORDER BY el.event_at DESC, el.id ASC, el.reason ASC
        LIMIT ${limit}`.execute(ctx.trx);
      return rows.map((r) => {
        const daysSinceEvent = Math.max(
          0,
          Math.floor((nowMs - new Date(r.event_at).getTime()) / 86_400_000),
        );
        return {
          recordId: r.id,
          values: {
            'envelope.id': r.id,
            'envelope.reason': r.reason,
            'envelope.sourceKind': r.source_kind,
            'envelope.confidential': false,
            'envelope.openChangeRequestCount': Number(r.open_cr_count),
            'envelope.daysSinceEvent': daysSinceEvent,
            'envelope.bucket': r.bucket,
          },
          summary: {
            envelopeId: r.id,
            reason: r.reason,
            sourceKind: r.source_kind,
            openChangeRequestCount: Number(r.open_cr_count),
            daysSinceEvent,
            bucket: r.bucket,
          },
        };
      });
    }

    case 'finance.month_end.approaching': {
      const { rows: appRows } = await sql<{ enabled: boolean }>`
        SELECT ludy_kernel.org_app_on(${ctx.orgId}::uuid, 'finance') AS enabled`.execute(ctx.trx);
      if (appRows[0]?.enabled !== true) {
        return [];
      }
      let q = ctx.trx
        .selectFrom('ludy_kernel.legal_entity')
        .select(['id'])
        .where('org_id', '=', ctx.orgId);
      if (effectiveEntityIds !== null) {
        q = q.where('id', 'in', [...effectiveEntityIds]);
      }
      const entities = await q.orderBy('is_default', 'desc').orderBy('id', 'asc').limit(limit).execute();
      const todayIso = vietnamDateIso(new Date());
      const activeWindows = evaluateMonthEndWindow(todayIso, triggerConfig);
      const currentBounds = monthEndPeriodBounds(todayIso.slice(0, 7), todayIso);
      const targetWindows =
        activeWindows.length > 0
          ? activeWindows
          : explicitTriggerConfig
            ? []
            : currentBounds
              ? [currentBounds]
              : [];
      const out: Array<{ recordId: string; values: Record<string, unknown>; summary: Record<string, unknown> }> = [];
      for (const ent of entities) {
        for (const w of targetWindows) {
          if (out.length >= limit) return out;
          const readiness = await loadFinanceMonthEndReadiness(
            ctx.trx,
            ctx.orgId,
            ent.id,
            w.period,
            w.monthFrom,
            w.monthNext,
            w.monthEndDate,
            todayIso,
          );
          if (readiness.periodLocked) continue;
          const isFirstWindow = flowId
            ? await isFirstMonthEndWindowForPeriod(ctx.trx, ctx.orgId, flowId, ent.id, w.period)
            : true;
          const windowLabel = formatMonthEndWindowLabel(w.daysUntilEnd, 'vi');
          out.push({
            recordId: ent.id,
            values: {
              'monthEnd.legalEntityId': ent.id,
              'monthEnd.period': w.period,
              'monthEnd.window': w.window,
              'monthEnd.daysUntilEnd': w.daysUntilEnd,
              'monthEnd.monthEndDate': w.monthEndDate,
              'monthEnd.hasData': readiness.hasData,
              'monthEnd.status': readiness.status,
              'monthEnd.statusLabel': flowMonthEndStatusLabel(readiness.status, 'vi'),
              'monthEnd.windowLabel': windowLabel,
              'monthEnd.pendingProposals': readiness.pendingProposals,
              'monthEnd.unbookedBankLines': readiness.unbookedBankLines,
              'monthEnd.portalListsCount': readiness.portalListsCount,
              'monthEnd.stockCloseOpen': readiness.stockCloseOpen,
              'monthEnd.stockCloseLabel': flowMonthEndStockCloseLabel(readiness.stockCloseOpen, 'vi'),
              'monthEnd.openItemsCount': readiness.openItemsCount,
              'monthEnd.isFirstWindowForPeriod': isFirstWindow,
            },
            summary: {
              legalEntityId: ent.id,
              period: w.period,
              window: w.window,
              windowLabel,
              monthEndDate: w.monthEndDate,
              daysUntilEnd: w.daysUntilEnd,
              hasData: readiness.hasData,
              status: readiness.status,
              pendingProposals: readiness.pendingProposals,
              unbookedBankLines: readiness.unbookedBankLines,
              portalListsCount: readiness.portalListsCount,
              stockCloseOpen: readiness.stockCloseOpen,
              openItemsCount: readiness.openItemsCount,
              isFirstWindowForPeriod: isFirstWindow,
            },
          });
        }
      }
      return out;
    }

    case 'finance.fx.revaluation_due': {
      // Read-only, caller-scoped preview (RLS + ctx_le_scope() + bounded LIMIT) reusing finance.fx.revaluation
      // (access: ALL) so Flow Builder previews real currency aggregates without calling the system-only *_eval query.
      if (ctx.actor.type !== 'user') {
        return [];
      }
      if (!ctx.installed('finance')) {
        return [];
      }
      const { rows: appRows } = await sql<{ enabled: boolean }>`
        SELECT ludy_kernel.org_app_on(${ctx.orgId}::uuid, 'finance') AS enabled`.execute(ctx.trx);
      if (appRows[0]?.enabled !== true) {
        return [];
      }
      const todayIso = vietnamDateIso(new Date());
      const activeWindows = evaluateMonthEndWindow(todayIso, triggerConfig);
      const currentBounds = monthEndPeriodBounds(todayIso.slice(0, 7), todayIso);
      const targetWindows =
        activeWindows.length > 0
          ? activeWindows
          : explicitTriggerConfig
            ? []
            : currentBounds
              ? [currentBounds]
              : [];
      if (targetWindows.length === 0) {
        return [];
      }
      const tenantRow = await ctx.trx
        .selectFrom('ludy_kernel.tenant')
        .select(['base_currency'])
        .where('org_id', '=', ctx.orgId)
        .executeTakeFirst();
      const bookCurrency = (tenantRow?.base_currency ?? 'VND').trim().toUpperCase();
      const maxAsOf = targetWindows.reduce((acc, w) => {
        const d = w.monthEndDate < todayIso ? w.monthEndDate : todayIso;
        return d > acc ? d : acc;
      }, '0000-01-01');
      const entityClause =
        effectiveEntityIds === null
          ? sql`TRUE`
          : sql`le.id = ANY(${sql.val([...effectiveEntityIds])}::uuid[])`;
      const entityScanLimit = Math.min(Math.max(limit * 5, 25), 50);
      const { rows: entities } = await sql<{ id: string }>`
        SELECT le.id
        FROM ludy_kernel.legal_entity le
        WHERE le.org_id = ${ctx.orgId}::uuid
          AND ${entityClause}
          AND EXISTS (
            SELECT 1
            FROM ludy_finance.purchase_document d
            WHERE d.org_id = le.org_id
              AND d.legal_entity_id = le.id
              AND d.invoice_date <= ${maxAsOf}::date
              AND d.exchange_rate IS NOT NULL
              AND d.foreign_total IS NOT NULL
              AND d.foreign_total > 0
              AND d.total > 0
              AND pg_catalog.upper(pg_catalog.btrim(d.currency)) <> ${bookCurrency}
              AND pg_catalog.upper(pg_catalog.btrim(d.currency)) ~ '^[A-Z]{3}$'
          )
        ORDER BY le.is_default DESC, le.id ASC
        LIMIT ${entityScanLimit}`.execute(ctx.trx);
      if (entities.length === 0) {
        return [];
      }

      const entityIds = entities.map((e) => e.id);
      const out: Array<{ recordId: string; values: Record<string, unknown>; summary: Record<string, unknown> }> = [];
      for (const w of targetWindows) {
        if (out.length >= limit) return out;
        const reportingDate = w.monthEndDate;
        const asOfDate = reportingDate < todayIso ? reportingDate : todayIso;
        const revalKey = fxRevalKey(reportingDate);
        const [standingRes, pendingRes] = await Promise.all([
          sql<{ legal_entity_id: string }>`
            SELECT DISTINCT e.legal_entity_id
            FROM ludy_finance.journal_entry e
            WHERE e.org_id = ${ctx.orgId}::uuid
              AND e.legal_entity_id = ANY(${sql.val(entityIds)}::uuid[])
              AND e.source_type = 'finance.journal_voucher'
              AND e.reverses_entry_id IS NULL
              AND pg_catalog.strpos(e.description, ${revalKey}) > 0
              AND NOT EXISTS (
                SELECT 1
                FROM ludy_finance.journal_entry r
                WHERE r.org_id = e.org_id
                  AND r.reverses_entry_id = e.id
                  AND r.entry_date <= ${reportingDate}::date
              )`.execute(ctx.trx),
          sql<{ legal_entity_id: string }>`
            SELECT DISTINCT payload->>'legalEntityId' AS legal_entity_id
            FROM ludy_kernel.proposal
            WHERE org_id = ${ctx.orgId}::uuid
              AND kind = ${JOURNAL_VOUCHER_KIND}
              AND status IN ('pending', 'approved')
              AND payload->>'legalEntityId' = ANY(${sql.val(entityIds)}::text[])
              AND pg_catalog.strpos(payload->>'description', ${revalKey}) > 0`.execute(ctx.trx),
        ]);
        const potentialStanding = new Set(standingRes.rows.map((r) => r.legal_entity_id));
        const pendingProposals = new Set(pendingRes.rows.map((r) => r.legal_entity_id));

        for (const ent of entities) {
          if (out.length >= limit) return out;
          const res = await ctx.query<FxRevaluation>('finance.fx.revaluation', {
            asOf: asOfDate,
            legalEntityId: ent.id,
            rates: [],
            items: [],
            excludedDocumentIds: [],
          });
          if (res.status !== 'ok') continue;
          const worksheet = res.value;
          if (potentialStanding.has(ent.id)) {
            const acctFilter =
              worksheet.destination === 'intl_direct'
                ? sql`(
                    (l.account_code COLLATE pg_catalog.ucs_basic >= '3300' AND l.account_code COLLATE pg_catalog.ucs_basic < '3301' AND l.account_code LIKE '3300%')
                    OR (l.account_code COLLATE pg_catalog.ucs_basic >= '7050' AND l.account_code COLLATE pg_catalog.ucs_basic < '7051' AND l.account_code LIKE '7050%')
                    OR (l.account_code COLLATE pg_catalog.ucs_basic >= '7150' AND l.account_code COLLATE pg_catalog.ucs_basic < '7151' AND l.account_code LIKE '7150%')
                  )`
                : sql`(
                    (l.account_code COLLATE pg_catalog.ucs_basic >= '413' AND l.account_code COLLATE pg_catalog.ucs_basic < '414' AND l.account_code LIKE '413%')
                    OR (l.account_code COLLATE pg_catalog.ucs_basic >= '515' AND l.account_code COLLATE pg_catalog.ucs_basic < '516' AND l.account_code LIKE '515%')
                    OR (l.account_code COLLATE pg_catalog.ucs_basic >= '635' AND l.account_code COLLATE pg_catalog.ucs_basic < '636' AND l.account_code LIKE '635%')
                  )`;
            const { rows: standingCheck } = await sql<{ exists: boolean }>`
              SELECT EXISTS (
                SELECT 1
                FROM ludy_finance.journal_entry e
                WHERE e.org_id = ${ctx.orgId}::uuid
                  AND e.legal_entity_id = ${ent.id}::uuid
                  AND e.source_type = 'finance.journal_voucher'
                  AND e.reverses_entry_id IS NULL
                  AND pg_catalog.strpos(e.description, ${revalKey}) > 0
                  AND NOT EXISTS (
                    SELECT 1
                    FROM ludy_finance.journal_entry r
                    WHERE r.org_id = e.org_id
                      AND r.reverses_entry_id = e.id
                      AND r.entry_date <= ${reportingDate}::date
                  )
                  AND EXISTS (
                    SELECT 1
                    FROM ludy_finance.journal_line l
                    WHERE l.org_id = e.org_id
                      AND l.legal_entity_id = e.legal_entity_id
                      AND l.entry_id = e.id
                      AND ${acctFilter}
                  )
              ) AS exists`.execute(ctx.trx);
            if (standingCheck[0]?.exists === true) continue;
          }

          const currencyAgg = new Map<
            string,
            {
              arCount: number;
              apCount: number;
              arForeignTotal: DecimalValue;
              apForeignTotal: DecimalValue;
              arBookTotal: DecimalValue;
              apBookTotal: DecimalValue;
            }
          >();
          // Strictly discard documentId, partyId, and label so zero PII enters dry-run previews.
          for (const row of worksheet.rows) {
            if (row.excluded || row.source !== 'invoice') continue;
            const cur = row.currency.trim().toUpperCase();
            if (!/^[A-Z]{3}$/.test(cur) || cur === bookCurrency) continue;
            let agg = currencyAgg.get(cur);
            if (!agg) {
              agg = {
                arCount: 0,
                apCount: 0,
                arForeignTotal: money(0),
                apForeignTotal: money(0),
                arBookTotal: money(0),
                apBookTotal: money(0),
              };
              currencyAgg.set(cur, agg);
            }
            if (row.side === 'asset') {
              agg.arCount += 1;
              agg.arForeignTotal = agg.arForeignTotal.plus(money(row.foreignBalance));
              agg.arBookTotal = agg.arBookTotal.plus(money(row.bookVnd));
            } else {
              agg.apCount += 1;
              agg.apForeignTotal = agg.apForeignTotal.plus(money(row.foreignBalance));
              agg.apBookTotal = agg.apBookTotal.plus(money(row.bookVnd));
            }
          }
          if (currencyAgg.size === 0) continue;

          const hasPendingProposal = pendingProposals.has(ent.id);
          const destinationLabel = formatFxRevaluationDestinationLabel(worksheet.destination, 'vi');
          const fmt = (v: DecimalValue): string => (v.isZero() ? '0' : v.toFixed());
          for (const currency of [...currencyAgg.keys()].sort()) {
            if (out.length >= limit) return out;
            const agg = currencyAgg.get(currency)!;
            const itemCount = agg.arCount + agg.apCount;
            if (itemCount === 0) continue;
            const arForeignTotal = fmt(agg.arForeignTotal);
            const apForeignTotal = fmt(agg.apForeignTotal);
            const arBookTotal = fmt(agg.arBookTotal);
            const apBookTotal = fmt(agg.apBookTotal);
            const exposureBookTotal = fmt(agg.arBookTotal.plus(agg.apBookTotal));
            out.push({
              recordId: ent.id,
              values: {
                'fxReval.legalEntityId': ent.id,
                'fxReval.asOfDate': asOfDate,
                'fxReval.reportingDate': reportingDate,
                'fxReval.period': w.period,
                'fxReval.regime': worksheet.regime,
                'fxReval.destination': worksheet.destination,
                'fxReval.destinationLabel': destinationLabel,
                'fxReval.currency': currency,
                'fxReval.bookCurrency': bookCurrency,
                'fxReval.itemCount': itemCount,
                'fxReval.arCount': agg.arCount,
                'fxReval.apCount': agg.apCount,
                'fxReval.arForeignTotal': arForeignTotal,
                'fxReval.apForeignTotal': apForeignTotal,
                'fxReval.arBookTotal': arBookTotal,
                'fxReval.apBookTotal': apBookTotal,
                'fxReval.exposureBookTotal': exposureBookTotal,
                'fxReval.hasPendingProposal': hasPendingProposal,
                'fxReval.truncated': worksheet.truncated,
                'fxReval.hasData': true,
              },
              summary: {
                legalEntityId: ent.id,
                hasData: true,
                status: 'active',
                asOfDate,
                reportingDate,
                period: w.period,
                regime: worksheet.regime,
                destination: worksheet.destination,
                destinationLabel,
                currency,
                bookCurrency,
                itemCount,
                arCount: agg.arCount,
                apCount: agg.apCount,
                arForeignTotal,
                apForeignTotal,
                arBookTotal,
                apBookTotal,
                exposureBookTotal,
                hasPendingProposal,
                truncated: worksheet.truncated,
              },
            });
          }
        }
      }
      return out;
    }

    case 'finance.depreciation.due': {
      // Read-only, caller-scoped preview (RLS + ctx_le_scope() + bounded LIMIT) reusing
      // finance.fixed_assets.depreciation_preflight (access: ALL) so Flow Builder previews real
      // aggregate depreciation figures without calling the system-only *_eval query (#14329).
      if (ctx.actor.type !== 'user') {
        return [];
      }
      if (!ctx.installed('finance')) {
        return [];
      }
      const { rows: appRows } = await sql<{ enabled: boolean }>`
        SELECT ludy_kernel.org_app_on(${ctx.orgId}::uuid, 'finance') AS enabled`.execute(ctx.trx);
      if (appRows[0]?.enabled !== true) {
        return [];
      }
      const todayIso = vietnamDateIso(new Date());
      const activeWindows = evaluateMonthEndWindow(todayIso, {
        leadDays: triggerConfig?.leadDays,
        graceDaysAfter: triggerConfig?.graceDaysAfter,
      });
      const currentBounds = monthEndPeriodBounds(todayIso.slice(0, 7), todayIso);
      const targetWindows =
        activeWindows.length > 0
          ? activeWindows
          : explicitTriggerConfig
            ? []
            : currentBounds
              ? [currentBounds]
              : [];
      if (targetWindows.length === 0) {
        return [];
      }
      const entityClause =
        effectiveEntityIds === null
          ? sql`TRUE`
          : sql`le.id = ANY(${sql.val([...effectiveEntityIds])}::uuid[])`;
      const entityScanLimit = Math.min(Math.max(limit * 5, 25), 50);
      const { rows: entities } = await sql<{ id: string }>`
        SELECT le.id
        FROM ludy_kernel.legal_entity le
        WHERE le.org_id = ${ctx.orgId}::uuid
          AND ${entityClause}
          AND EXISTS (
            SELECT 1
            FROM ludy_finance.fixed_asset fa
            WHERE fa.org_id = le.org_id
              AND fa.legal_entity_id = le.id
          )
        ORDER BY le.is_default DESC, le.id ASC
        LIMIT ${entityScanLimit}`.execute(ctx.trx);
      if (entities.length === 0) {
        return [];
      }

      const ASSET_PREFLIGHT_LIMIT = 5000;
      const entityIds = entities.map((e) => e.id);
      const { rows: truncRows } = await sql<{ legal_entity_id: string; cnt: number }>`
        SELECT e.id AS legal_entity_id,
               (SELECT pg_catalog.count(*)::int
                FROM (
                  SELECT 1
                  FROM ludy_finance.fixed_asset fa
                  WHERE fa.org_id = ${ctx.orgId}::uuid
                    AND fa.legal_entity_id = e.id
                  LIMIT ${ASSET_PREFLIGHT_LIMIT + 1}
                ) sub) AS cnt
        FROM ludy_kernel.legal_entity e
        WHERE e.org_id = ${ctx.orgId}::uuid
          AND e.id = ANY(${sql.val(entityIds)}::uuid[])`.execute(ctx.trx);
      const truncatedByEntity = new Map(truncRows.map((r) => [r.legal_entity_id, r.cnt > ASSET_PREFLIGHT_LIMIT]));

      const out: Array<{ recordId: string; values: Record<string, unknown>; summary: Record<string, unknown> }> = [];
      for (const w of targetWindows) {
        if (out.length >= limit) return out;
        for (const ent of entities) {
          if (out.length >= limit) return out;
          const res = await ctx.query<DepreciationPreflightReport>(
            'finance.fixed_assets.depreciation_preflight',
            { legalEntityId: ent.id, month: w.period },
          );
          if (res.status !== 'ok') continue;
          const report = res.value;
          if (report.periodLocked) continue;

          const truncated = truncatedByEntity.get(ent.id) ?? false;
          let blockingAnomalyCount = 0;
          let warningAnomalyCount = 0;
          for (const anomaly of report.anomalies) {
            if (anomaly.severity === 'blocking') blockingAnomalyCount += 1;
            else if (anomaly.severity === 'warning') warningAnomalyCount += 1;
          }
          const anomalyCount = report.anomalies.length;
          const needsReview =
            truncated ||
            report.dueCount > 0 ||
            blockingAnomalyCount > 0 ||
            warningAnomalyCount > 0 ||
            report.heldBackCount > 0;
          if (!needsReview) continue;

          // Strictly emit aggregate depreciation counts and canonical decimal.js totals
          // (discard report.items and report.anomalies so zero asset names, asset IDs, or supplier PII leak).
          out.push({
            recordId: ent.id,
            values: {
              'depreciation.legalEntityId': ent.id,
              'depreciation.month': report.month,
              'depreciation.reportingDate': w.monthEndDate,
              'depreciation.regime': report.regime,
              'depreciation.currency': report.currency,
              'depreciation.periodLocked': report.periodLocked,
              'depreciation.canPrepareProposal': report.canPrepareProposal,
              'depreciation.dueCount': report.dueCount,
              'depreciation.postedCount': report.postedCount,
              'depreciation.fullyAmortizedCount': report.fullyAmortizedCount,
              'depreciation.heldBackCount': report.heldBackCount,
              'depreciation.fixedAssetDueCount': report.fixedAssets.dueCount,
              'depreciation.prepaidDueCount': report.prepaidCosts.dueCount,
              'depreciation.anomalyCount': anomalyCount,
              'depreciation.blockingAnomalyCount': blockingAnomalyCount,
              'depreciation.warningAnomalyCount': warningAnomalyCount,
              'depreciation.dueMonthlyCharge': report.dueMonthlyCharge,
              'depreciation.fixedDueMonthlyCharge': report.fixedAssets.dueMonthlyCharge,
              'depreciation.prepaidDueMonthlyCharge': report.prepaidCosts.dueMonthlyCharge,
              'depreciation.postedThisMonthTotal': report.postedThisMonthTotal,
              'depreciation.closingNbv': report.closingNbv,
              'depreciation.hasAnomalies': anomalyCount > 0,
              'depreciation.needsReview': needsReview,
              'depreciation.truncated': truncated,
              'depreciation.hasData': true,
            },
            summary: {
              legalEntityId: ent.id,
              hasData: true,
              status: 'active',
              month: report.month,
              reportingDate: w.monthEndDate,
              regime: report.regime,
              currency: report.currency,
              periodLocked: report.periodLocked,
              canPrepareProposal: report.canPrepareProposal,
              dueCount: report.dueCount,
              postedCount: report.postedCount,
              fullyAmortizedCount: report.fullyAmortizedCount,
              heldBackCount: report.heldBackCount,
              fixedAssetDueCount: report.fixedAssets.dueCount,
              prepaidDueCount: report.prepaidCosts.dueCount,
              anomalyCount,
              blockingAnomalyCount,
              warningAnomalyCount,
              dueMonthlyCharge: report.dueMonthlyCharge,
              fixedDueMonthlyCharge: report.fixedAssets.dueMonthlyCharge,
              prepaidDueMonthlyCharge: report.prepaidCosts.dueMonthlyCharge,
              postedThisMonthTotal: report.postedThisMonthTotal,
              closingNbv: report.closingNbv,
              hasAnomalies: anomalyCount > 0,
              needsReview,
              truncated,
            },
          });
        }
      }
      return out;
    }

    case 'finance.tax_deadline.approaching': {
      // Delegate to finance.flow.tax_deadline_preview so dry-run shares loadOpenVatReadinessSupplements,
      // buildTaxCalendarHub, and buildTaxCalendarBriefFacts directly with live runs (blockerCount parity).
      const horizonDays =
        typeof triggerConfig?.horizonDays === 'number' && Number.isFinite(triggerConfig.horizonDays)
          ? Math.max(1, Math.min(Math.floor(triggerConfig.horizonDays), 14))
          : 14;
      const res = await ctx.query<FlowTaxDeadlineCandidateShape[]>('finance.flow.tax_deadline_preview', {
        ...(legalEntityId !== null
          ? { legalEntityId }
          : effectiveEntityIds !== null
            ? { legalEntityIds: effectiveEntityIds.slice(0, 500) }
            : {}),
        horizonDays,
        limit,
        includeNoData: true,
        includeReadiness: true,
      });
      if (res.status !== 'ok') {
        return [];
      }
      return res.value.map((item) => {
        if (!item.hasData || !item.obligation || !item.period || !item.dueDate || !item.bucket) {
          return {
            recordId: item.legalEntityId,
            values: {
              'taxDeadline.legalEntityId': item.legalEntityId,
              'taxDeadline.obligation': '',
              'taxDeadline.obligationLabel': 'Chưa có dữ liệu thuế',
              'taxDeadline.period': '',
              'taxDeadline.dueDate': '',
              'taxDeadline.daysLeft': 0,
              'taxDeadline.bucket': 'd14',
              'taxDeadline.bucketLabel': 'chưa có dữ liệu',
              'taxDeadline.overdue': false,
              'taxDeadline.readiness': 'no_data',
              'taxDeadline.readinessLabel': 'chưa có dữ liệu',
              'taxDeadline.blockerCount': 0,
              'taxDeadline.attentionCount': 0,
              'taxDeadline.hasData': false,
              'taxDeadline.overdueCount': 0,
              'taxDeadline.dueSoon7dCount': 0,
              'taxDeadline.blockedCount': 0,
              'taxDeadline.fctOpenCount': 0,
            },
            summary: { legalEntityId: item.legalEntityId, hasData: false, status: 'no_data' },
          };
        }
        const daysLeft = item.daysLeft ?? 0;
        const bucketLabel = formatTaxDeadlineBucketLabel(item.bucket, daysLeft, 'vi');
        return {
          recordId: item.legalEntityId,
          values: {
            'taxDeadline.legalEntityId': item.legalEntityId,
            'taxDeadline.obligation': item.obligation,
            'taxDeadline.obligationLabel': flowTaxDeadlineObligationLabel(item.obligation, 'vi'),
            'taxDeadline.period': item.period,
            'taxDeadline.dueDate': item.dueDate,
            'taxDeadline.daysLeft': daysLeft,
            'taxDeadline.bucket': item.bucket,
            'taxDeadline.bucketLabel': bucketLabel,
            'taxDeadline.overdue': item.overdue,
            'taxDeadline.readiness': item.readiness,
            'taxDeadline.readinessLabel': flowTaxDeadlineReadinessLabel(item.readiness, 'vi'),
            'taxDeadline.blockerCount': item.blockerCount,
            'taxDeadline.attentionCount': item.attentionCount,
            'taxDeadline.hasData': true,
            'taxDeadline.overdueCount': item.overdueCount,
            'taxDeadline.dueSoon7dCount': item.dueSoon7dCount,
            'taxDeadline.blockedCount': item.blockedCount,
            'taxDeadline.fctOpenCount': item.fctOpenCount,
          },
          summary: {
            legalEntityId: item.legalEntityId,
            hasData: true,
            status: 'active',
            obligation: item.obligation,
            period: item.period,
            dueDate: item.dueDate,
            daysLeft,
            bucket: item.bucket,
            bucketLabel,
            readiness: item.readiness,
            blockerCount: item.blockerCount,
            attentionCount: item.attentionCount,
            overdueCount: item.overdueCount,
            dueSoon7dCount: item.dueSoon7dCount,
            blockedCount: item.blockedCount,
            fctOpenCount: item.fctOpenCount,
          },
        };
      });
    }

    default:
      return [];
  }
}

export const flowDryRun = defineQuery({
  name: 'kernel.flow.dry_run',
  input: zFlowDryRunInput,
  access: ADMIN_ROLES,
  handler: async (ctx, input): Promise<FlowDryRunResult> => {
    let triggerEvent: FlowTriggerEvent;
    let triggerConfig: Readonly<Record<string, unknown>> | undefined;
    let conditions: FlowConditions;
    let legalEntityId: string | null = input.legalEntityId ?? null;

    if (input.flowId) {
      const flow = await ctx.trx
        .selectFrom('ludy_kernel.automation_flow')
        .select(['trigger_event', 'trigger_config', 'conditions', 'legal_entity_id'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.flowId)
        .executeTakeFirst();
      if (!flow) throw new DomainError('NOT_FOUND', 404, 'Flow not found');
      triggerEvent = flow.trigger_event as FlowTriggerEvent;
      triggerConfig = input.triggerConfig ?? asRecord(flow.trigger_config);
      const parsed = zFlowConditions.safeParse(flow.conditions);
      conditions = parsed.success ? parsed.data : { combinator: 'and', rules: [] };
      if (legalEntityId === null) legalEntityId = flow.legal_entity_id;
    } else if (input.triggerEvent) {
      triggerEvent = input.triggerEvent;
      triggerConfig = input.triggerConfig;
      conditions = input.conditions ?? { combinator: 'and', rules: [] };
    } else {
      throw new DomainError('VALIDATION', 422, 'Either flowId or triggerEvent is required for dry run');
    }

    if (input.triggerConfig !== undefined) {
      const triggerConfigError = validateFlowTriggerConfig(triggerEvent, input.triggerConfig);
      if (triggerConfigError) {
        throw new DomainError('VALIDATION', 422, triggerConfigError);
      }
    }

    if (legalEntityId !== null) {
      await assertLegalEntityExistsAndAccessible(ctx.trx, ctx.orgId, legalEntityId);
    }
    const { rows: scopeRows } = await sql<{ scope: string[] | null }>`
      SELECT ludy_kernel.ctx_le_scope() AS scope
    `.execute(ctx.trx);
    const scopeList = scopeRows[0]?.scope ?? [];
    const allowedEntityIds: readonly string[] | '*' = scopeList.includes('*') ? '*' : scopeList;

    validateConditionFields(triggerEvent, conditions);
    const triggerModule = FLOW_TRIGGER_SPECS[triggerEvent].module;
    if (triggerModule !== 'kernel') {
      if (ctx.appEnabled) {
        if (!(await ctx.appEnabled(triggerModule))) {
          return { triggerEvent, checked: 0, matched: 0, samples: [] };
        }
      } else {
        const offApps = await offAppsOf(ctx.trx, ctx.orgId);
        if (!ctx.installed(triggerModule) || offApps.includes(triggerModule)) {
          return { triggerEvent, checked: 0, matched: 0, samples: [] };
        }
      }
    }
    const limit = Math.min(input.limit ?? FLOW_LIMITS.DRY_RUN_LIMIT, FLOW_LIMITS.DRY_RUN_LIMIT);
    const rows = await loadDryRunSamples(
      ctx,
      triggerEvent,
      limit,
      legalEntityId,
      allowedEntityIds,
      triggerConfig,
      input.flowId,
      conditions,
      input.triggerConfig !== undefined,
    );
    const allowlist = FLOW_TRIGGER_SPECS[triggerEvent].fields;

    let matched = 0;
    const samples = rows.map((row) => {
      const ok = evaluateFlowConditions(conditions, new Map(Object.entries(row.values)), allowlist);
      if (ok) matched += 1;
      return {
        recordId: row.recordId,
        matched: ok,
        summary: row.summary,
      };
    });

    return {
      triggerEvent,
      checked: samples.length,
      matched,
      samples,
    };
  },
});

// --- Slice 2: AI Preflight (4-Level Kill Switches), AI Step Recorder, Scheduled Sweeps & Starter Templates ---

const COWORKER_MODULES_MAP: Readonly<Record<CoworkerKey, readonly string[]>> = {
  gm: ['kernel'],
  finance: ['finance', 'hr'],
  sales: ['crm', 'conversations'],
  marketing: ['social', 'ads', 'email'],
  analytics: ['analytics'],
  system: ['kernel'],
};

const TENANT_SELECTABLE_COWORKER_KEYS: ReadonlySet<string> = new Set([
  'gm',
  'finance',
  'sales',
  'marketing',
]);

function resolveStepCoworkerKey(stepConfig: Record<string, unknown>, triggerModule: string): CoworkerKey {
  const domainCoworker: CoworkerKey = COWORKER_BY_MODULE[triggerModule] ?? 'gm';
  const raw = stepConfig.coworkerKey;
  if (typeof raw === 'string' && TENANT_SELECTABLE_COWORKER_KEYS.has(raw)) {
    // Never allow tenant step config to downgrade a paid trigger domain to free 'gm' (or supply internal keys).
    if ((PAID_COWORKER_KEYS as ReadonlySet<string>).has(domainCoworker) && raw === 'gm') {
      return domainCoworker;
    }
    return raw as CoworkerKey;
  }
  return domainCoworker;
}

async function resolveCanonicalAgentTargets(
  trx: Transaction<Database>,
  orgId: string,
  coworkerKey: CoworkerKey,
): Promise<{
  readonly targets: string[];
  readonly primaryAgentId: string | null;
  readonly entitlementBlocked: boolean;
}> {
  const modules = COWORKER_MODULES_MAP[coworkerKey] ?? ['kernel'];
  const { rows: agentRows } = await sql<{ id: string; status: string }>`
    SELECT DISTINCT a.id::text AS id, a.status
    FROM ludy_kernel.agent a
    LEFT JOIN ludy_kernel.position p
      ON p.org_id = a.org_id AND p.holder_agent_id = a.id
    LEFT JOIN ludy_kernel.agent_template at
      ON at.key = a.template_key
    WHERE a.org_id = ${orgId}::uuid
      AND a.kind <> 'member_vy'
      AND (
        (${coworkerKey} = 'gm' AND a.template_key = 'gm')
        OR p.module = ANY(${sql.val([...modules])}::text[])
        OR at.module = ANY(${sql.val([...modules])}::text[])
      )
    ORDER BY a.id::text ASC`.execute(trx);

  const targets = new Set<string>();
  let primaryAgentId: string | null = null;
  for (const r of agentRows) {
    const id = r.id.toLowerCase();
    if (!primaryAgentId && r.status === 'active') primaryAgentId = id;
    targets.add(id);
  }

  let entitlementBlocked = false;
  if (coworkerKey !== 'analytics') {
    const entitlements = await trx
      .selectFrom('ludy_kernel.org_coworker_entitlement')
      .select(['id', 'external_agent_id', 'status', 'billing_entitled', 'billing_disabled'])
      .where('org_id', '=', orgId)
      .where('coworker_key', '=', coworkerKey)
      .execute();
    for (const ent of entitlements) {
      targets.add(ent.id.toLowerCase());
      if (ent.external_agent_id && isUuid(ent.external_agent_id)) {
        targets.add(ent.external_agent_id.toLowerCase());
      }
    }
    if ((PAID_COWORKER_KEYS as ReadonlySet<string>).has(coworkerKey)) {
      entitlementBlocked = !entitlements.some(
        (ent) => ent.status === 'active' && ent.billing_entitled === true && ent.billing_disabled !== true,
      );
    } else if (coworkerKey === 'gm' || coworkerKey === 'system') {
      entitlementBlocked = entitlements.some(
        (ent) => ent.status !== 'active' || ent.billing_disabled === true,
      );
    }
  }

  return { targets: [...targets], primaryAgentId, entitlementBlocked };
}

async function checkFourLevelKillSwitch(
  trx: Transaction<Database>,
  orgId: string,
  triggerModule: string,
  coworkerModules: readonly string[],
  agentTargets: readonly string[],
): Promise<{ readonly blocked: boolean; readonly level: 'global' | 'org' | 'module' | 'agent' | null }> {
  const moduleTargets = Array.from(new Set(['kernel', triggerModule, ...coworkerModules]));
  const normalizedAgents = agentTargets
    .map((t) => t.trim().toLowerCase())
    .filter((t) => t.length > 0 && t.length <= 128);

  const { rows } = await sql<{
    global_on: boolean;
    org_on: boolean;
    module_on: boolean;
    agent_on: boolean;
  }>`
    SELECT
      ludy_kernel.global_kill_switch_on('ai') AS global_on,
      EXISTS (
        SELECT 1 FROM ludy_kernel.kill_switch k
        WHERE k.org_id = ${orgId}::uuid AND k.released_at IS NULL AND k.scope = 'org'
      ) AS org_on,
      EXISTS (
        SELECT 1 FROM ludy_kernel.kill_switch k
        WHERE k.org_id = ${orgId}::uuid AND k.released_at IS NULL AND k.scope = 'module'
          AND k.target = ANY(${sql.val(moduleTargets)}::text[])
      ) AS module_on,
      EXISTS (
        SELECT 1 FROM ludy_kernel.kill_switch k
        WHERE k.org_id = ${orgId}::uuid AND k.released_at IS NULL AND k.scope = 'agent'
          AND k.target = ANY(${sql.val(normalizedAgents)}::text[])
      ) AS agent_on`.execute(trx);

  const r = rows[0];
  if (r?.global_on) return { blocked: true, level: 'global' };
  if (r?.org_on) return { blocked: true, level: 'org' };
  if (r?.module_on) return { blocked: true, level: 'module' };
  if (r?.agent_on) return { blocked: true, level: 'agent' };
  return { blocked: false, level: null };
}

export type FlowAiPreflightRequestPayload =
  | {
      readonly kind: 'ai.classify';
      readonly language: 'vi' | 'en';
      readonly allowedLabels: readonly string[];
      readonly sourceText: string;
      readonly instruction?: string | undefined;
      readonly fallbackLabel?: string | undefined;
    }
  | {
      readonly kind: 'ai.extract';
      readonly language: 'vi' | 'en';
      readonly fields: readonly { readonly key: string; readonly description?: string | undefined }[];
      readonly sourceText: string;
      readonly instruction?: string | undefined;
    }
  | {
      readonly kind: 'ai.summarize';
      readonly language: 'vi' | 'en';
      readonly purpose?: 'generic' | 'renewal_brief' | undefined;
      readonly sourceText: string;
      readonly facts: Readonly<Record<string, string | number | boolean | null>>;
      readonly instruction?: string | undefined;
      readonly fallbackText?: string | undefined;
    }
  | {
      readonly kind: 'ai.draft';
      readonly language: 'vi' | 'en';
      readonly purpose:
        | 'payment_reminder'
        | 'inbound_reply'
        | 'deal_followup'
        | 'internal_note'
        | 'sign_installment_reminder'
        | 'generic';
      readonly sourceText: string;
      readonly facts: Readonly<Record<string, string | number | boolean | null>>;
      readonly instruction?: string | undefined;
      readonly includeSubject?: boolean | undefined;
      readonly forbidNewNumbers?: boolean | undefined;
      readonly fallbackSubject?: string | null | undefined;
      readonly fallbackBody?: string | undefined;
    };

export type FlowAiPreflightResult =
  | {
      readonly proceed: false;
      readonly reasonCode: string;
      readonly resumeDispatch?: {
        readonly flowId: string;
        readonly idempotencyKey: string;
        readonly triggerEventId: string;
        readonly triggerEventType: FlowTriggerEvent;
      };
    }
  | {
      readonly proceed: true;
      readonly flowId: string;
      readonly runId: string;
      readonly stepIndex: number;
      readonly stepId: string;
      readonly actionType: FlowAiAction;
      readonly idempotencyKey: string;
      readonly triggerEventId: string;
      readonly triggerEventType: FlowTriggerEvent;
      readonly onAiUnavailable: FlowAiUnavailableMode;
      readonly killSwitchBlocked: boolean;
      readonly killSwitchLevel: 'global' | 'org' | 'module' | 'agent' | null;
      readonly entitlementBlocked: boolean;
      readonly confidentialBlocked: boolean;
      readonly autoDraftBlocked: boolean;
      readonly fallbackTainted: boolean;
      readonly effectiveModule: string;
      readonly resolvedAgentId: string | null;
      readonly sourceMessageSeq: number | null;
      readonly claimStartedAt: string;
      readonly request: FlowAiPreflightRequestPayload;
    };

async function collectTriggerAiContext(
  trx: Transaction<Database>,
  orgId: string,
  triggerEvent: FlowTriggerEvent,
  ref: NormalizedTriggerRef,
  hydratedValues: Readonly<Record<string, unknown>>,
  confidential: boolean,
  autoDraftBlocked: boolean,
): Promise<{
  sourceText: string;
  facts: Record<string, string | number | boolean | null>;
  sourceMessageSeq: number | null;
}> {
  if (confidential) {
    return { sourceText: '', facts: {}, sourceMessageSeq: null };
  }
  const facts: Record<string, string | number | boolean | null> = {};
  for (const [k, v] of Object.entries(hydratedValues)) {
    if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean' || v === null) {
      facts[k] = v;
    }
  }

  let sourceText = '';
  let sourceMessageSeq: number | null = null;
  if (triggerEvent === 'kernel.conversation.inbound_recorded') {
    const msgId = ref.ids.messageId;
    const convId = ref.ids.conversationId ?? ref.recordId;
    if (autoDraftBlocked) {
      // Org opted out of AI reading customer words (conversation_setting.auto_draft = false):
      // never select conversation_message.body; only read seq so deterministic fallback keeps lastSeenSeq (#13631).
      if (msgId && convId) {
        const msg = await trx
          .selectFrom('ludy_kernel.conversation_message')
          .select(['seq'])
          .where('org_id', '=', orgId)
          .where('conversation_id', '=', convId)
          .where('id', '=', msgId)
          .executeTakeFirst();
        if (typeof msg?.seq === 'number') sourceMessageSeq = msg.seq;
      } else if (convId) {
        const msg = await trx
          .selectFrom('ludy_kernel.conversation_message')
          .select(['seq'])
          .where('org_id', '=', orgId)
          .where('conversation_id', '=', convId)
          .orderBy('seq', 'desc')
          .limit(1)
          .executeTakeFirst();
        if (typeof msg?.seq === 'number') sourceMessageSeq = msg.seq;
      }
    } else if (msgId && convId) {
      const msg = await trx
        .selectFrom('ludy_kernel.conversation_message')
        .select(['body', 'seq'])
        .where('org_id', '=', orgId)
        .where('conversation_id', '=', convId)
        .where('id', '=', msgId)
        .executeTakeFirst();
      if (msg?.body) sourceText = msg.body;
      if (typeof msg?.seq === 'number') sourceMessageSeq = msg.seq;
    } else if (convId) {
      const msg = await trx
        .selectFrom('ludy_kernel.conversation_message')
        .select(['body', 'seq'])
        .where('org_id', '=', orgId)
        .where('conversation_id', '=', convId)
        .orderBy('seq', 'desc')
        .limit(1)
        .executeTakeFirst();
      if (msg?.body) sourceText = msg.body;
      if (typeof msg?.seq === 'number') sourceMessageSeq = msg.seq;
    }
  } else if (triggerEvent === 'crm.booking.scheduled' && typeof hydratedValues['party.id'] === 'string') {
    const party = await trx
      .selectFrom('ludy_kernel.party')
      .select(['name', 'kind'])
      .where('org_id', '=', orgId)
      .where('id', '=', hydratedValues['party.id'])
      .executeTakeFirst();
    if (party?.name) {
      facts['party.name'] = party.name;
      sourceText = `Booking with ${party.name} (${party.kind}).`;
    }
  } else if (triggerEvent === 'finance.invoice.overdue' && typeof hydratedValues['party.id'] === 'string') {
    const party = await trx
      .selectFrom('ludy_kernel.party')
      .select(['name'])
      .where('org_id', '=', orgId)
      .where('id', '=', hydratedValues['party.id'])
      .executeTakeFirst();
    if (party?.name) facts['party.name'] = party.name;
    sourceText = `Invoice overdue ${String(hydratedValues['invoice.overdueDays'] ?? 0)} days, amount ${String(hydratedValues['invoice.amountDue'] ?? '0')} ${String(hydratedValues['invoice.currency'] ?? 'VND')}.`;
  } else if (triggerEvent === 'crm.deal.stale') {
    sourceText = `Deal stale ${String(hydratedValues['deal.staleDays'] ?? 0)} days, amount ${String(hydratedValues['deal.amount'] ?? '0')} ${String(hydratedValues['deal.currency'] ?? 'VND')}.`;
  } else if (triggerEvent === 'projects.budget.threshold_crossed') {
    sourceText = `Project budget reached ${String(hydratedValues['budget.usedPercent'] ?? 0)}% (${String(hydratedValues['budget.costAlertTier'] ?? 'warning')}).`;
  } else if (triggerEvent === 'finance.expense_budget.threshold_crossed') {
    // Strictly zero-PII aggregate facts only (never party names, MST, or template labels).
    for (const k of Object.keys(facts)) {
      if (!k.startsWith('budget.')) delete facts[k];
    }
    const pct = hydratedValues['budget.percentUsed'];
    const pctText = typeof pct === 'number' && Number.isFinite(pct) ? `${pct}%` : 'no cap';
    sourceText = `Expense budget category ${String(hydratedValues['budget.category'] ?? 'office_other')} reached ${pctText} (${String(hydratedValues['budget.status'] ?? 'warning')}, threshold ${String(hydratedValues['budget.threshold'] ?? 80)}%) for ${String(hydratedValues['budget.month'] ?? '')}.`;
  } else if (triggerEvent === 'finance.recurring_expense.due') {
    // Defense-in-depth: never pass recurring template labels/descriptions into any LLM prompt.
    delete facts['recurring.description'];
    delete facts['recurring.partyId'];
    sourceText = '';
  } else if (triggerEvent === 'finance.month_end.approaching') {
    // Strictly aggregate readiness counts and flags only (zero raw account numbers, party names, tax codes, or credentials).
    for (const k of Object.keys(facts)) {
      if (!k.startsWith('monthEnd.')) delete facts[k];
    }
    sourceText = `Month-end close readiness for period ${String(hydratedValues['monthEnd.period'] ?? '')} (window ${String(hydratedValues['monthEnd.window'] ?? '')}, month end ${String(hydratedValues['monthEnd.monthEndDate'] ?? '')}): hasData=${String(hydratedValues['monthEnd.hasData'] === true)}, status=${String(hydratedValues['monthEnd.status'] ?? 'no_data')}, pendingProposals=${String(hydratedValues['monthEnd.pendingProposals'] ?? 0)}, unbookedBankLines=${String(hydratedValues['monthEnd.unbookedBankLines'] ?? 0)}, portalListsCount=${String(hydratedValues['monthEnd.portalListsCount'] ?? 0)}, stockCloseOpen=${String(hydratedValues['monthEnd.stockCloseOpen'] === true)}, openItemsCount=${String(hydratedValues['monthEnd.openItemsCount'] ?? 0)}. Zero raw account numbers or secrets provided. Human reviews and locks period in Ludy Finance.`;
  } else if (triggerEvent === 'finance.tax_deadline.approaching') {
    // Strictly PII-free readiness facts only (zero amounts, tax codes, party names, receipt numbers, or GDT credentials; ADR-0036 O3).
    for (const k of Object.keys(facts)) {
      if (!k.startsWith('taxDeadline.')) delete facts[k];
    }
    sourceText = `Tax deadline readiness for ${String(hydratedValues['taxDeadline.obligation'] ?? '')} period ${String(hydratedValues['taxDeadline.period'] ?? '')} (due ${String(hydratedValues['taxDeadline.dueDate'] ?? '')}, bucket ${String(hydratedValues['taxDeadline.bucket'] ?? '')}, daysLeft ${String(hydratedValues['taxDeadline.daysLeft'] ?? 0)}): hasData=${String(hydratedValues['taxDeadline.hasData'] === true)}, readiness=${String(hydratedValues['taxDeadline.readiness'] ?? 'no_data')}, blockerCount=${String(hydratedValues['taxDeadline.blockerCount'] ?? 0)}, attentionCount=${String(hydratedValues['taxDeadline.attentionCount'] ?? 0)}, overdueCount=${String(hydratedValues['taxDeadline.overdueCount'] ?? 0)}, dueSoon7dCount=${String(hydratedValues['taxDeadline.dueSoon7dCount'] ?? 0)}, blockedCount=${String(hydratedValues['taxDeadline.blockedCount'] ?? 0)}, fctOpenCount=${String(hydratedValues['taxDeadline.fctOpenCount'] ?? 0)}. Zero amounts, tax codes, or credentials provided. Human files manually on GDT portal and uploads receipt (#8257).`;
  } else if (triggerEvent === 'finance.payable.overdue') {
    // Strictly aggregate counts and aging flags only (zero supplier names, bank account numbers, payment credentials, or amounts sent to LLM).
    for (const k of Object.keys(facts)) {
      if (
        !k.startsWith('payableOverdue.') ||
        k === 'payableOverdue.bucketAmountDue' ||
        k === 'payableOverdue.totalOverdueAmount'
      ) {
        delete facts[k];
      }
    }
    sourceText = `Overdue supplier payables (TK 331) aggregate counts as of ${String(hydratedValues['payableOverdue.asOfDate'] ?? '')}, bucket ${String(hydratedValues['payableOverdue.bucket'] ?? '')}: bucketSupplierCount=${String(hydratedValues['payableOverdue.bucketSupplierCount'] ?? 0)}, bucketDocumentCount=${String(hydratedValues['payableOverdue.bucketDocumentCount'] ?? 0)}, maxDaysOverdue=${String(hydratedValues['payableOverdue.maxDaysOverdue'] ?? 0)}, oldestDueDate=${String(hydratedValues['payableOverdue.oldestDueDate'] ?? '')}, totalOverdueSupplierCount=${String(hydratedValues['payableOverdue.totalOverdueSupplierCount'] ?? 0)}, totalOverdueDocumentCount=${String(hydratedValues['payableOverdue.totalOverdueDocumentCount'] ?? 0)}, estimatedDueDates=${String(hydratedValues['payableOverdue.estimatedDueDates'] === true)}, truncated=${String(hydratedValues['payableOverdue.truncated'] === true)}. Zero supplier names, bank account numbers, amounts, or payment credentials provided. Human reviews and schedules supplier payment in Ludy Finance.`;
  } else if (triggerEvent === 'finance.advance.overdue') {
    // Strict allowlist: aggregate counts and aging metadata only (excludes legalEntityId, employee names, party UUIDs, amounts, and any future fields).
    const allowedAdvanceOverdueKeys = new Set([
      'advanceOverdue.asOfDate',
      'advanceOverdue.accountCode',
      'advanceOverdue.bucket',
      'advanceOverdue.bucketLabel',
      'advanceOverdue.currency',
      'advanceOverdue.bucketPersonCount',
      'advanceOverdue.maxDaysOpen',
      'advanceOverdue.totalOverduePersonCount',
      'advanceOverdue.overSettledCount',
      'advanceOverdue.truncated',
      'advanceOverdue.hasData',
    ]);
    for (const k of Object.keys(facts)) {
      if (!allowedAdvanceOverdueKeys.has(k)) {
        delete facts[k];
      }
    }
    sourceText = `Overdue employee advances (TK ${String(hydratedValues['advanceOverdue.accountCode'] ?? '141')}) aggregate counts as of ${String(hydratedValues['advanceOverdue.asOfDate'] ?? '')}, bucket ${String(hydratedValues['advanceOverdue.bucket'] ?? '')}: bucketPersonCount=${String(hydratedValues['advanceOverdue.bucketPersonCount'] ?? 0)}, maxDaysOpen=${String(hydratedValues['advanceOverdue.maxDaysOpen'] ?? 0)}, totalOverduePersonCount=${String(hydratedValues['advanceOverdue.totalOverduePersonCount'] ?? 0)}, overSettledCount=${String(hydratedValues['advanceOverdue.overSettledCount'] ?? 0)}, truncated=${String(hydratedValues['advanceOverdue.truncated'] === true)}. Zero employee names, party UUIDs, or amounts provided. Human reviews in Ludy Finance; zero automatic payroll deduction or ledger writes.`;
  } else if (triggerEvent === 'finance.bank.balance_mismatch') {
    // Strictly sanitized diagnostic counts and drift bucket only (zero account codes, bank account numbers, balances, or amounts sent to LLM).
    for (const k of Object.keys(facts)) {
      if (
        !k.startsWith('bankMismatch.') ||
        k === 'bankMismatch.accountCode' ||
        k === 'bankMismatch.statementBalance' ||
        k === 'bankMismatch.ledgerBalance' ||
        k === 'bankMismatch.difference' ||
        k === 'bankMismatch.absDifference'
      ) {
        delete facts[k];
      }
    }
    sourceText = `Bank statement running balance mismatch diagnostics (statementDate=${String(hydratedValues['bankMismatch.statementDate'] ?? '')}, driftBucket=${String(hydratedValues['bankMismatch.driftBucket'] ?? '')}, likelyCause=${String(hydratedValues['bankMismatch.likelyCause'] ?? 'unknown')}): manualVoucherCount=${String(hydratedValues['bankMismatch.manualVoucherCount'] ?? 0)}, duplicateLineCount=${String(hydratedValues['bankMismatch.duplicateLineCount'] ?? 0)}, balanceBreakCount=${String(hydratedValues['bankMismatch.balanceBreakCount'] ?? 0)}. Zero account codes, bank account numbers, raw balances, or amounts provided. Human reconciles manually in Ludy Finance before month-end close.`;
  } else if (triggerEvent === 'finance.stock.low') {
    // Strictly sanitized urgency bucket and timing facts only (zero item names, SKU codes, supplier details, prices, or raw quantities sent to LLM).
    for (const k of Object.keys(facts)) {
      if (
        k !== 'stockLow.asOfDate' &&
        k !== 'stockLow.bucket' &&
        k !== 'stockLow.bucketLabel' &&
        k !== 'stockLow.leadDays' &&
        k !== 'stockLow.coverDays' &&
        k !== 'stockLow.hasData'
      ) {
        delete facts[k];
      }
    }
    sourceText = `Low-stock reorder alert (asOfDate=${String(hydratedValues['stockLow.asOfDate'] ?? '')}, bucket=${String(hydratedValues['stockLow.bucket'] ?? '')}, coverDays=${String(hydratedValues['stockLow.coverDays'] ?? 0)}, leadDays=${String(hydratedValues['stockLow.leadDays'] ?? 14)}). Zero item names, SKU codes, supplier details, prices, or raw quantities provided. Human reviews reorder list in Ludy Finance; zero automatic purchase orders or outbound supplier messages.`;
  } else if (triggerEvent === 'finance.fx.revaluation_due') {
    // Strict allowlist: keep only non-PII, non-amount summary metadata (excludes legalEntityId, any monetary totals, and any future fields).
    const allowedFxKeys = new Set([
      'fxReval.asOfDate',
      'fxReval.reportingDate',
      'fxReval.period',
      'fxReval.regime',
      'fxReval.destination',
      'fxReval.destinationLabel',
      'fxReval.currency',
      'fxReval.bookCurrency',
      'fxReval.itemCount',
      'fxReval.arCount',
      'fxReval.apCount',
      'fxReval.hasPendingProposal',
      'fxReval.truncated',
      'fxReval.hasData',
    ]);
    for (const k of Object.keys(facts)) {
      if (!allowedFxKeys.has(k)) {
        delete facts[k];
      }
    }
    sourceText = `Period-end FX revaluation review (${String(hydratedValues['fxReval.currency'] ?? '')}, period=${String(hydratedValues['fxReval.period'] ?? '')}, reportingDate=${String(hydratedValues['fxReval.reportingDate'] ?? '')}, asOfDate=${String(hydratedValues['fxReval.asOfDate'] ?? '')}, regime=${String(hydratedValues['fxReval.regime'] ?? '')}, destination=${String(hydratedValues['fxReval.destination'] ?? '')}): itemCount=${String(hydratedValues['fxReval.itemCount'] ?? 0)}, arCount=${String(hydratedValues['fxReval.arCount'] ?? 0)}, apCount=${String(hydratedValues['fxReval.apCount'] ?? 0)}, hasPendingProposal=${String(hydratedValues['fxReval.hasPendingProposal'] === true)}, truncated=${String(hydratedValues['fxReval.truncated'] === true)}. Zero party names, party UUIDs, invoice details, or monetary amounts provided. Human adds FX cash/bank balances and rates in Ludy Finance; zero automatic voucher posting.`;
  } else if (triggerEvent === 'finance.depreciation.due') {
    // Strict allowlist: keep only non-PII, non-amount summary metadata (excludes legalEntityId, all monetary totals, and any future fields).
    const allowedDepreciationKeys = new Set([
      'depreciation.month',
      'depreciation.reportingDate',
      'depreciation.regime',
      'depreciation.currency',
      'depreciation.periodLocked',
      'depreciation.canPrepareProposal',
      'depreciation.dueCount',
      'depreciation.postedCount',
      'depreciation.fullyAmortizedCount',
      'depreciation.heldBackCount',
      'depreciation.fixedAssetDueCount',
      'depreciation.prepaidDueCount',
      'depreciation.anomalyCount',
      'depreciation.blockingAnomalyCount',
      'depreciation.warningAnomalyCount',
      'depreciation.hasAnomalies',
      'depreciation.needsReview',
      'depreciation.truncated',
      'depreciation.hasData',
    ]);
    for (const k of Object.keys(facts)) {
      if (!allowedDepreciationKeys.has(k)) {
        delete facts[k];
      }
    }
    sourceText = `Monthly depreciation review (month=${String(hydratedValues['depreciation.month'] ?? '')}, reportingDate=${String(hydratedValues['depreciation.reportingDate'] ?? '')}, regime=${String(hydratedValues['depreciation.regime'] ?? '')}, currency=${String(hydratedValues['depreciation.currency'] ?? 'VND')}): dueCount=${String(hydratedValues['depreciation.dueCount'] ?? 0)}, fixedAssetDueCount=${String(hydratedValues['depreciation.fixedAssetDueCount'] ?? 0)}, prepaidDueCount=${String(hydratedValues['depreciation.prepaidDueCount'] ?? 0)}, heldBackCount=${String(hydratedValues['depreciation.heldBackCount'] ?? 0)}, blockingAnomalyCount=${String(hydratedValues['depreciation.blockingAnomalyCount'] ?? 0)}, warningAnomalyCount=${String(hydratedValues['depreciation.warningAnomalyCount'] ?? 0)}, truncated=${String(hydratedValues['depreciation.truncated'] === true)}. Zero asset names, asset IDs, supplier details, or monetary amounts provided. Human reviews schedule in Ludy Finance; zero automatic voucher posting.`;
  } else if (triggerEvent === 'finance.recurring_sales.due') {
    // Strict allowlist: keep only non-PII, non-amount summary metadata (excludes legalEntityId, all monetary totals, and any future fields).
    const allowedRecurringSalesKeys = new Set([
      'recurringSales.asOfDate',
      'recurringSales.period',
      'recurringSales.horizonDays',
      'recurringSales.currency',
      'recurringSales.bucket',
      'recurringSales.bucketLabel',
      'recurringSales.activeScheduleCount',
      'recurringSales.pausedScheduleCount',
      'recurringSales.endedScheduleCount',
      'recurringSales.dueTodayCount',
      'recurringSales.dueWithinHorizonCount',
      'recurringSales.unissuedCount',
      'recurringSales.overdueCount',
      'recurringSales.failedRunCount',
      'recurringSales.needsReview',
      'recurringSales.truncated',
      'recurringSales.hasData',
    ]);
    for (const k of Object.keys(facts)) {
      if (!allowedRecurringSalesKeys.has(k)) {
        delete facts[k];
      }
    }
    sourceText = `Recurring sales invoice review (period=${String(hydratedValues['recurringSales.period'] ?? '')}, asOfDate=${String(hydratedValues['recurringSales.asOfDate'] ?? '')}, horizonDays=${String(hydratedValues['recurringSales.horizonDays'] ?? 14)}, bucket=${String(hydratedValues['recurringSales.bucket'] ?? '')}, currency=${String(hydratedValues['recurringSales.currency'] ?? 'VND')}): dueTodayCount=${String(hydratedValues['recurringSales.dueTodayCount'] ?? 0)}, dueWithinHorizonCount=${String(hydratedValues['recurringSales.dueWithinHorizonCount'] ?? 0)}, unissuedCount=${String(hydratedValues['recurringSales.unissuedCount'] ?? 0)}, overdueCount=${String(hydratedValues['recurringSales.overdueCount'] ?? 0)}, failedRunCount=${String(hydratedValues['recurringSales.failedRunCount'] ?? 0)}, truncated=${String(hydratedValues['recurringSales.truncated'] === true)}. Zero customer names, invoice IDs, line descriptions, or monetary totals provided. Human reviews in Ludy Finance before manual issuance; zero auto-issue or outbound sends.`;
  } else if (triggerEvent === 'finance.stock_lot.expiring_soon') {
    // Strict allowlist: keep only compact non-PII summary metadata (excludes legalEntityId, money totals, supplier names, lot codes, item names, and internal UUIDs).
    const allowedStockLotKeys = new Set([
      'stockLot.asOfDate',
      'stockLot.period',
      'stockLot.warnDays',
      'stockLot.bucket',
      'stockLot.bucketLabel',
      'stockLot.expiredCount',
      'stockLot.expiringCount',
      'stockLot.totalFlaggedCount',
      'stockLot.needsReview',
      'stockLot.hasData',
    ]);
    for (const k of Object.keys(facts)) {
      if (!allowedStockLotKeys.has(k)) {
        delete facts[k];
      }
    }
    sourceText = `FEFO inventory lot expiry review (period=${String(hydratedValues['stockLot.period'] ?? '')}, asOfDate=${String(hydratedValues['stockLot.asOfDate'] ?? '')}, warnDays=${String(hydratedValues['stockLot.warnDays'] ?? 30)}, bucket=${String(hydratedValues['stockLot.bucket'] ?? '')}): expiredCount=${String(hydratedValues['stockLot.expiredCount'] ?? 0)}, expiringCount=${String(hydratedValues['stockLot.expiringCount'] ?? 0)}. Zero supplier names, lot codes, item names, internal UUIDs, or monetary totals provided. Human reviews under FEFO in Ludy Finance; zero auto-writeoff or stock mutations.`;
  } else if (triggerEvent === 'finance.fct.unassessed_due') {
    // Strict allowlist: keep only non-PII, non-amount summary metadata (excludes legalEntityId, all monetary totals, and any future fields).
    const allowedFctKeys = new Set([
      'fct.asOfDate',
      'fct.period',
      'fct.currency',
      'fct.liabilityAccount',
      'fct.bucket',
      'fct.bucketLabel',
      'fct.unassessedCount',
      'fct.draftCount',
      'fct.postedCount',
      'fct.voidedCount',
      'fct.assessmentCount',
      'fct.filingLifecycle',
      'fct.hasReceipt',
      'fct.needsReview',
      'fct.truncated',
      'fct.hasData',
    ]);
    for (const k of Object.keys(facts)) {
      if (!allowedFctKeys.has(k)) {
        delete facts[k];
      }
    }
    sourceText = `FCT Circular 103/2014 Form 01/NTNN review (period=${String(hydratedValues['fct.period'] ?? '')}, asOfDate=${String(hydratedValues['fct.asOfDate'] ?? '')}, bucket=${String(hydratedValues['fct.bucket'] ?? '')}, liabilityAccount=${String(hydratedValues['fct.liabilityAccount'] ?? '33382')}, filingLifecycle=${String(hydratedValues['fct.filingLifecycle'] ?? 'not_filed')}): unassessedCount=${String(hydratedValues['fct.unassessedCount'] ?? 0)}, draftCount=${String(hydratedValues['fct.draftCount'] ?? 0)}, postedCount=${String(hydratedValues['fct.postedCount'] ?? 0)}, truncated=${String(hydratedValues['fct.truncated'] === true)}. Zero supplier names, tax codes, invoice numbers, invoice IDs, free text, or monetary totals provided. Human reviews and approves R3 posting in Ludy Finance; zero auto-posting or auto-filing.`;
  } else if (triggerEvent === 'finance.missing_invoices.detected') {
    // Strict allowlist: keep only non-PII, non-amount summary metadata (excludes legalEntityId, all monetary totals, and any future fields).
    const allowedMissingInvoicesKeys = new Set([
      'missingInvoices.asOfDate',
      'missingInvoices.period',
      'missingInvoices.currency',
      'missingInvoices.bucket',
      'missingInvoices.bucketLabel',
      'missingInvoices.missingCount',
      'missingInvoices.missingForeignCount',
      'missingInvoices.missingUnvaluedCount',
      'missingInvoices.amountMismatchCount',
      'missingInvoices.amountMismatchForeignCount',
      'missingInvoices.inInboxCount',
      'missingInvoices.voidInLudyCount',
      'missingInvoices.portalInvoiceCount',
      'missingInvoices.matchedCount',
      'missingInvoices.totalFlaggedCount',
      'missingInvoices.hasSkippedRows',
      'missingInvoices.needsReview',
      'missingInvoices.truncated',
      'missingInvoices.hasData',
    ]);
    for (const k of Object.keys(facts)) {
      if (!allowedMissingInvoicesKeys.has(k)) {
        delete facts[k];
      }
    }
    const isPeriodTooLarge = hydratedValues['missingInvoices.bucket'] === 'period_too_large';
    if (isPeriodTooLarge) {
      for (const k of [
        'missingInvoices.missingCount',
        'missingInvoices.missingForeignCount',
        'missingInvoices.missingUnvaluedCount',
        'missingInvoices.amountMismatchCount',
        'missingInvoices.amountMismatchForeignCount',
        'missingInvoices.inInboxCount',
        'missingInvoices.voidInLudyCount',
        'missingInvoices.portalInvoiceCount',
        'missingInvoices.matchedCount',
        'missingInvoices.totalFlaggedCount',
      ]) {
        delete facts[k];
      }
      sourceText = `Purchase portal invoice reconciliation review (period=${String(hydratedValues['missingInvoices.period'] ?? '')}, asOfDate=${String(hydratedValues['missingInvoices.asOfDate'] ?? '')}, bucket=period_too_large, truncated=true): period exceeded the automatic reconciliation limit and was skipped; counts are unknown. Zero seller names, tax codes, invoice numbers, invoice IDs, free text, or monetary totals provided. Human reviews in Tax Portal Reconciliation before manually approving any email request (missingInvoicesRequest); zero auto-email or auto-posting.`;
    } else {
      sourceText = `Purchase portal invoice reconciliation review (period=${String(hydratedValues['missingInvoices.period'] ?? '')}, asOfDate=${String(hydratedValues['missingInvoices.asOfDate'] ?? '')}, bucket=${String(hydratedValues['missingInvoices.bucket'] ?? '')}): missingCount=${String(hydratedValues['missingInvoices.missingCount'] ?? 0)}, amountMismatchCount=${String(hydratedValues['missingInvoices.amountMismatchCount'] ?? 0)}, inInboxCount=${String(hydratedValues['missingInvoices.inInboxCount'] ?? 0)}, matchedCount=${String(hydratedValues['missingInvoices.matchedCount'] ?? 0)}, portalInvoiceCount=${String(hydratedValues['missingInvoices.portalInvoiceCount'] ?? 0)}, hasSkippedRows=${String(hydratedValues['missingInvoices.hasSkippedRows'] === true)}, truncated=${String(hydratedValues['missingInvoices.truncated'] === true)}. Zero seller names, tax codes, invoice numbers, invoice IDs, free text, or monetary totals provided. Human reviews and manually approves any email request (missingInvoicesRequest); zero auto-email or auto-posting.`;
    }
  } else if (triggerEvent === 'finance.document_request.overdue') {
    // Strict allowlist: keep only non-PII aggregate counts and day-overdue bucket metadata
    // (excludes legalEntityId UUID, runKey, recipient names/emails, bank line notes, and link tokens).
    const allowedDocumentRequestKeys = new Set([
      'documentRequest.asOfDate',
      'documentRequest.period',
      'documentRequest.bucket',
      'documentRequest.bucketLabel',
      'documentRequest.bucketRequestCount',
      'documentRequest.overdueRequestCount',
      'documentRequest.bucketD1to3Count',
      'documentRequest.bucketD4to7Count',
      'documentRequest.bucketD8PlusCount',
      'documentRequest.openItemCount',
      'documentRequest.pendingItemCount',
      'documentRequest.receivedItemCount',
      'documentRequest.receivedPendingReviewCount',
      'documentRequest.reminderDueCount',
      'documentRequest.hasActiveLinkCount',
      'documentRequest.channelEmailCount',
      'documentRequest.channelLinkCount',
      'documentRequest.channelZaloCopyCount',
      'documentRequest.maxDaysOverdue',
      'documentRequest.oldestDueDate',
      'documentRequest.needsReview',
      'documentRequest.hasData',
    ]);
    for (const k of Object.keys(facts)) {
      if (!allowedDocumentRequestKeys.has(k)) {
        delete facts[k];
      }
    }
    sourceText = `Overdue bank-line document requests review (period=${String(hydratedValues['documentRequest.period'] ?? '')}, asOfDate=${String(hydratedValues['documentRequest.asOfDate'] ?? '')}, bucket=${String(hydratedValues['documentRequest.bucket'] ?? '')}): bucketRequestCount=${String(hydratedValues['documentRequest.bucketRequestCount'] ?? 0)}, overdueRequestCount=${String(hydratedValues['documentRequest.overdueRequestCount'] ?? 0)}, openItemCount=${String(hydratedValues['documentRequest.openItemCount'] ?? 0)}, receivedPendingReviewCount=${String(hydratedValues['documentRequest.receivedPendingReviewCount'] ?? 0)}, reminderDueCount=${String(hydratedValues['documentRequest.reminderDueCount'] ?? 0)}, maxDaysOverdue=${String(hydratedValues['documentRequest.maxDaysOverdue'] ?? 0)}. Zero recipient names/emails, bank line notes, link tokens, or UUIDs provided. Human reviews and manually approves reminders (finance.document_request.remind); zero auto-send.`;
  } else if (triggerEvent === 'finance.balance_confirmation.disputed_unhandled') {
    // Strict allowlist: keep only non-PII aggregate counts by escalation bucket and direction 131/331
    // (excludes legalEntityId UUID, runKey, entity/party names, tax codes, responder names, dispute notes,
    // claimed amounts, and link token hashes).
    const allowedBalanceConfirmationKeys = new Set([
      'balanceConfirmation.asOfDate',
      'balanceConfirmation.period',
      'balanceConfirmation.bucket',
      'balanceConfirmation.bucketLabel',
      'balanceConfirmation.bucketRequestCount',
      'balanceConfirmation.disputedTotalCount',
      'balanceConfirmation.triageFailedCount',
      'balanceConfirmation.triagePendingStaleCount',
      'balanceConfirmation.disputedD4to7Count',
      'balanceConfirmation.disputedD8PlusCount',
      'balanceConfirmation.triageCompletedCount',
      'balanceConfirmation.direction131Count',
      'balanceConfirmation.direction331Count',
      'balanceConfirmation.maxDaysDisputed',
      'balanceConfirmation.oldestRespondedDate',
      'balanceConfirmation.needsReview',
      'balanceConfirmation.hasData',
    ]);
    for (const k of Object.keys(facts)) {
      if (!allowedBalanceConfirmationKeys.has(k)) {
        delete facts[k];
      }
    }
    sourceText = `Disputed balance confirmation review (period=${String(hydratedValues['balanceConfirmation.period'] ?? '')}, asOfDate=${String(hydratedValues['balanceConfirmation.asOfDate'] ?? '')}, bucket=${String(hydratedValues['balanceConfirmation.bucket'] ?? '')}): bucketRequestCount=${String(hydratedValues['balanceConfirmation.bucketRequestCount'] ?? 0)}, disputedTotalCount=${String(hydratedValues['balanceConfirmation.disputedTotalCount'] ?? 0)}, triageFailedCount=${String(hydratedValues['balanceConfirmation.triageFailedCount'] ?? 0)}, triagePendingStaleCount=${String(hydratedValues['balanceConfirmation.triagePendingStaleCount'] ?? 0)}, disputedD4to7Count=${String(hydratedValues['balanceConfirmation.disputedD4to7Count'] ?? 0)}, disputedD8PlusCount=${String(hydratedValues['balanceConfirmation.disputedD8PlusCount'] ?? 0)}, triageCompletedCount=${String(hydratedValues['balanceConfirmation.triageCompletedCount'] ?? 0)}, direction131Count=${String(hydratedValues['balanceConfirmation.direction131Count'] ?? 0)}, direction331Count=${String(hydratedValues['balanceConfirmation.direction331Count'] ?? 0)}, maxDaysDisputed=${String(hydratedValues['balanceConfirmation.maxDaysDisputed'] ?? 0)}. Zero party names, tax codes, responder names, dispute notes, claimed amounts, token hashes, or UUIDs provided. Human reviews and resolves manually in Ludy Finance; zero auto-send or auto-posting.`;
  } else if (triggerEvent === 'finance.einvoice_notice.pending_followup') {
    // Strict allowlist: keep only non-PII aggregate counts by aging bucket, error field, and todo state
    // (excludes legalEntityId UUID, runKey, correct_text, party/buyer names or addresses, tax codes,
    // invoice numbers, mail IDs, and draft/notice/user UUIDs).
    const allowedEinvoiceNoticeKeys = new Set([
      'einvoiceNotice.asOfDate',
      'einvoiceNotice.period',
      'einvoiceNotice.bucket',
      'einvoiceNotice.bucketLabel',
      'einvoiceNotice.bucketNoticeCount',
      'einvoiceNotice.pendingTotalCount',
      'einvoiceNotice.buyerNoticeTodoCount',
      'einvoiceNotice.buyerNoticeMailLinkedCount',
      'einvoiceNotice.formTodoCount',
      'einvoiceNotice.bothTodoCount',
      'einvoiceNotice.fieldBuyerNameCount',
      'einvoiceNotice.fieldBuyerAddressCount',
      'einvoiceNotice.fieldAmountInWordsCount',
      'einvoiceNotice.bucketD1to3Count',
      'einvoiceNotice.bucketD4to7Count',
      'einvoiceNotice.bucketD8PlusCount',
      'einvoiceNotice.maxDaysPending',
      'einvoiceNotice.oldestCreatedDate',
      'einvoiceNotice.needsReview',
      'einvoiceNotice.hasData',
    ]);
    for (const k of Object.keys(facts)) {
      if (!allowedEinvoiceNoticeKeys.has(k)) {
        delete facts[k];
      }
    }
    sourceText = `Pending VN e-invoice 04/SS-HDDT error notices review (period=${String(hydratedValues['einvoiceNotice.period'] ?? '')}, asOfDate=${String(hydratedValues['einvoiceNotice.asOfDate'] ?? '')}, bucket=${String(hydratedValues['einvoiceNotice.bucket'] ?? '')}): bucketNoticeCount=${String(hydratedValues['einvoiceNotice.bucketNoticeCount'] ?? 0)}, pendingTotalCount=${String(hydratedValues['einvoiceNotice.pendingTotalCount'] ?? 0)}, buyerNoticeTodoCount=${String(hydratedValues['einvoiceNotice.buyerNoticeTodoCount'] ?? 0)}, buyerNoticeMailLinkedCount=${String(hydratedValues['einvoiceNotice.buyerNoticeMailLinkedCount'] ?? 0)}, formTodoCount=${String(hydratedValues['einvoiceNotice.formTodoCount'] ?? 0)}, bothTodoCount=${String(hydratedValues['einvoiceNotice.bothTodoCount'] ?? 0)}, fieldBuyerNameCount=${String(hydratedValues['einvoiceNotice.fieldBuyerNameCount'] ?? 0)}, fieldBuyerAddressCount=${String(hydratedValues['einvoiceNotice.fieldBuyerAddressCount'] ?? 0)}, fieldAmountInWordsCount=${String(hydratedValues['einvoiceNotice.fieldAmountInWordsCount'] ?? 0)}, bucketD1to3Count=${String(hydratedValues['einvoiceNotice.bucketD1to3Count'] ?? 0)}, bucketD4to7Count=${String(hydratedValues['einvoiceNotice.bucketD4to7Count'] ?? 0)}, bucketD8PlusCount=${String(hydratedValues['einvoiceNotice.bucketD8PlusCount'] ?? 0)}, maxDaysPending=${String(hydratedValues['einvoiceNotice.maxDaysPending'] ?? 0)}. Zero correct_text, party names, invoice numbers, mail IDs, or UUIDs provided. Human reviews and completes manually in Ludy Finance; zero auto-send or auto-filing.`;
  } else if (triggerEvent === 'finance.misa_amis_push.attention_needed') {
    // Strict allowlist: keep only non-PII aggregate counts by escalation bucket and source_type
    // (excludes legalEntityId UUID, runKey, reason text, org_refid, org_refno, party names,
    // amounts, payload digests, params, and row/source/connection UUIDs).
    const allowedMisaAmisPushKeys = new Set([
      'misaAmisPush.asOfDate',
      'misaAmisPush.period',
      'misaAmisPush.bucket',
      'misaAmisPush.bucketLabel',
      'misaAmisPush.bucketPushCount',
      'misaAmisPush.attentionTotalCount',
      'misaAmisPush.ambiguousOver3dCount',
      'misaAmisPush.sentOver24hCount',
      'misaAmisPush.failedOrRefusedCount',
      'misaAmisPush.failedCount',
      'misaAmisPush.refusedCount',
      'misaAmisPush.stuckQueuedOrSendingCount',
      'misaAmisPush.stuckQueuedCount',
      'misaAmisPush.stuckSendingCount',
      'misaAmisPush.cashVoucherCount',
      'misaAmisPush.purchaseDocumentCount',
      'misaAmisPush.salesDocumentCount',
      'misaAmisPush.maxDaysPending',
      'misaAmisPush.oldestPendingDate',
      'misaAmisPush.needsReview',
      'misaAmisPush.hasData',
    ]);
    for (const k of Object.keys(facts)) {
      if (!allowedMisaAmisPushKeys.has(k)) {
        delete facts[k];
      }
    }
    sourceText = `MISA AMIS push attention review (period=${String(hydratedValues['misaAmisPush.period'] ?? '')}, asOfDate=${String(hydratedValues['misaAmisPush.asOfDate'] ?? '')}, bucket=${String(hydratedValues['misaAmisPush.bucket'] ?? '')}): bucketPushCount=${String(hydratedValues['misaAmisPush.bucketPushCount'] ?? 0)}, attentionTotalCount=${String(hydratedValues['misaAmisPush.attentionTotalCount'] ?? 0)}, ambiguousOver3dCount=${String(hydratedValues['misaAmisPush.ambiguousOver3dCount'] ?? 0)}, sentOver24hCount=${String(hydratedValues['misaAmisPush.sentOver24hCount'] ?? 0)}, failedCount=${String(hydratedValues['misaAmisPush.failedCount'] ?? 0)}, refusedCount=${String(hydratedValues['misaAmisPush.refusedCount'] ?? 0)}, stuckQueuedCount=${String(hydratedValues['misaAmisPush.stuckQueuedCount'] ?? 0)}, stuckSendingCount=${String(hydratedValues['misaAmisPush.stuckSendingCount'] ?? 0)}, cashVoucherCount=${String(hydratedValues['misaAmisPush.cashVoucherCount'] ?? 0)}, purchaseDocumentCount=${String(hydratedValues['misaAmisPush.purchaseDocumentCount'] ?? 0)}, salesDocumentCount=${String(hydratedValues['misaAmisPush.salesDocumentCount'] ?? 0)}, maxDaysPending=${String(hydratedValues['misaAmisPush.maxDaysPending'] ?? 0)}. Zero reason text, org_refid/org_refno, party names, amounts, or row UUIDs provided. Human checks AMIS manually before confirming any re-push; zero auto-retry or auto-push.`;
  } else if (triggerEvent === 'finance.bank_feed.sync_attention') {
    // Strict allowlist: keep only closed outcome-bucket counts and staleness metadata
    // (excludes legalEntityId UUID, runKey, bank_account, external_account_id,
    // account_number, cursor, display_name, status_reason, and connection/row UUIDs).
    const allowedBankFeedKeys = new Set([
      'bankFeed.asOfDate',
      'bankFeed.period',
      'bankFeed.bucket',
      'bankFeed.bucketLabel',
      'bankFeed.bucketAccountCount',
      'bankFeed.attentionTotalCount',
      'bankFeed.actionRequiredCount',
      'bankFeed.connectionInactiveCount',
      'bankFeed.credentialsCount',
      'bankFeed.clockCount',
      'bankFeed.configCount',
      'bankFeed.badPageCount',
      'bankFeed.tooManyLinesCount',
      'bankFeed.transientFailureCount',
      'bankFeed.rateLimitedCount',
      'bankFeed.upstreamCount',
      'bankFeed.staleOrNeverSyncedCount',
      'bankFeed.staleSyncedCount',
      'bankFeed.neverSyncedCount',
      'bankFeed.maxDaysStale',
      'bankFeed.oldestPendingDate',
      'bankFeed.needsReview',
      'bankFeed.hasData',
    ]);
    for (const k of Object.keys(facts)) {
      if (!allowedBankFeedKeys.has(k)) {
        delete facts[k];
      }
    }
    sourceText = `Bank feed sync attention review (period=${String(hydratedValues['bankFeed.period'] ?? '')}, asOfDate=${String(hydratedValues['bankFeed.asOfDate'] ?? '')}, bucket=${String(hydratedValues['bankFeed.bucket'] ?? '')}): bucketAccountCount=${String(hydratedValues['bankFeed.bucketAccountCount'] ?? 0)}, attentionTotalCount=${String(hydratedValues['bankFeed.attentionTotalCount'] ?? 0)}, connectionInactiveCount=${String(hydratedValues['bankFeed.connectionInactiveCount'] ?? 0)}, credentialsCount=${String(hydratedValues['bankFeed.credentialsCount'] ?? 0)}, clockCount=${String(hydratedValues['bankFeed.clockCount'] ?? 0)}, configCount=${String(hydratedValues['bankFeed.configCount'] ?? 0)}, badPageCount=${String(hydratedValues['bankFeed.badPageCount'] ?? 0)}, tooManyLinesCount=${String(hydratedValues['bankFeed.tooManyLinesCount'] ?? 0)}, rateLimitedCount=${String(hydratedValues['bankFeed.rateLimitedCount'] ?? 0)}, upstreamCount=${String(hydratedValues['bankFeed.upstreamCount'] ?? 0)}, staleSyncedCount=${String(hydratedValues['bankFeed.staleSyncedCount'] ?? 0)}, neverSyncedCount=${String(hydratedValues['bankFeed.neverSyncedCount'] ?? 0)}, maxDaysStale=${String(hydratedValues['bankFeed.maxDaysStale'] ?? 0)}. Zero bank_account, external_account_id, account_number, or UUIDs provided. Reconnecting credentials stays human owner/admin work.`;
  } else if (triggerEvent === 'finance.einvoice_draft.stuck_or_failed') {
    // Strict allowlist: keep only non-PII aggregate counts by escalation bucket and state
    // (excludes legalEntityId UUID, runKey, buyer tax codes, names, addresses, emails,
    // identities, amounts, error codes/messages, issued numbers, provider refs, and draft/series/file UUIDs).
    const allowedEinvoiceDraftKeys = new Set([
      'einvoiceDraft.asOfDate',
      'einvoiceDraft.period',
      'einvoiceDraft.bucket',
      'einvoiceDraft.bucketLabel',
      'einvoiceDraft.bucketDraftCount',
      'einvoiceDraft.attentionTotalCount',
      'einvoiceDraft.failedOrRejectedCount',
      'einvoiceDraft.failedCount',
      'einvoiceDraft.rejectedCount',
      'einvoiceDraft.releasedWithErrorCount',
      'einvoiceDraft.stuckSubmittingOrPendingCount',
      'einvoiceDraft.stuckSubmittingCount',
      'einvoiceDraft.stuckPendingCount',
      'einvoiceDraft.issuedMissingFilesCount',
      'einvoiceDraft.missingXmlCount',
      'einvoiceDraft.missingPdfCount',
      'einvoiceDraft.maxDaysPending',
      'einvoiceDraft.oldestPendingDate',
      'einvoiceDraft.needsReview',
      'einvoiceDraft.hasData',
    ]);
    for (const k of Object.keys(facts)) {
      if (!allowedEinvoiceDraftKeys.has(k)) {
        delete facts[k];
      }
    }
    sourceText = `VN sales e-invoice health review (period=${String(hydratedValues['einvoiceDraft.period'] ?? '')}, asOfDate=${String(hydratedValues['einvoiceDraft.asOfDate'] ?? '')}, bucket=${String(hydratedValues['einvoiceDraft.bucket'] ?? '')}): bucketDraftCount=${String(hydratedValues['einvoiceDraft.bucketDraftCount'] ?? 0)}, attentionTotalCount=${String(hydratedValues['einvoiceDraft.attentionTotalCount'] ?? 0)}, failedCount=${String(hydratedValues['einvoiceDraft.failedCount'] ?? 0)}, rejectedCount=${String(hydratedValues['einvoiceDraft.rejectedCount'] ?? 0)}, releasedWithErrorCount=${String(hydratedValues['einvoiceDraft.releasedWithErrorCount'] ?? 0)}, stuckSubmittingCount=${String(hydratedValues['einvoiceDraft.stuckSubmittingCount'] ?? 0)}, stuckPendingCount=${String(hydratedValues['einvoiceDraft.stuckPendingCount'] ?? 0)}, issuedMissingFilesCount=${String(hydratedValues['einvoiceDraft.issuedMissingFilesCount'] ?? 0)}, missingXmlCount=${String(hydratedValues['einvoiceDraft.missingXmlCount'] ?? 0)}, missingPdfCount=${String(hydratedValues['einvoiceDraft.missingPdfCount'] ?? 0)}, maxDaysPending=${String(hydratedValues['einvoiceDraft.maxDaysPending'] ?? 0)}. Zero tax codes, buyer names/emails, amounts, error codes, issued numbers, or UUIDs provided. Human reviews and acts manually in Ludy Finance; zero auto-issue or auto-retry.`;
  } else if (triggerEvent === 'finance.stock_count.draft_overdue') {
    // Strict allowlist: keep only non-PII aggregate counts by age bucket
    // (excludes legalEntityId UUID, runKey, notes, amounts, item names, loss norms,
    // and row/warehouse/user/voucher UUIDs).
    const allowedStockCountKeys = new Set([
      'stockCount.asOfDate',
      'stockCount.period',
      'stockCount.bucket',
      'stockCount.bucketLabel',
      'stockCount.bucketDraftCount',
      'stockCount.attentionTotalCount',
      'stockCount.overdue30dCount',
      'stockCount.overdue14dCount',
      'stockCount.overdue7dCount',
      'stockCount.priorMonthDraftCount',
      'stockCount.priorMonthTotalCount',
      'stockCount.closedMonthDraftCount',
      'stockCount.maxDaysOld',
      'stockCount.oldestCountDate',
      'stockCount.needsReview',
      'stockCount.hasData',
    ]);
    for (const k of Object.keys(facts)) {
      if (!allowedStockCountKeys.has(k)) {
        delete facts[k];
      }
    }
    sourceText = `Overdue draft stock count review (period=${String(hydratedValues['stockCount.period'] ?? '')}, asOfDate=${String(hydratedValues['stockCount.asOfDate'] ?? '')}, bucket=${String(hydratedValues['stockCount.bucket'] ?? '')}): bucketDraftCount=${String(hydratedValues['stockCount.bucketDraftCount'] ?? 0)}, attentionTotalCount=${String(hydratedValues['stockCount.attentionTotalCount'] ?? 0)}, overdue30dCount=${String(hydratedValues['stockCount.overdue30dCount'] ?? 0)}, overdue14dCount=${String(hydratedValues['stockCount.overdue14dCount'] ?? 0)}, overdue7dCount=${String(hydratedValues['stockCount.overdue7dCount'] ?? 0)}, priorMonthDraftCount=${String(hydratedValues['stockCount.priorMonthDraftCount'] ?? 0)}, priorMonthTotalCount=${String(hydratedValues['stockCount.priorMonthTotalCount'] ?? 0)}, closedMonthDraftCount=${String(hydratedValues['stockCount.closedMonthDraftCount'] ?? 0)}, maxDaysOld=${String(hydratedValues['stockCount.maxDaysOld'] ?? 0)}. Zero notes, amounts, item names, loss norms, or UUIDs provided. Human reviews and acts manually in Ludy Finance; zero auto-confirm, auto-cancel, or JE posting.`;
  } else if (triggerEvent === 'finance.disbursement_batch.attention_needed') {
    // Strict allowlist: keep only non-PII aggregate counts and decimal-string VND totals
    // (excludes legalEntityId UUID, runKey, vendor names, bank accounts, references,
    // error text, cancel reasons, and batch/proposal/user UUIDs).
    const allowedDisbursementBatchKeys = new Set([
      'disbursementBatch.asOfDate',
      'disbursementBatch.period',
      'disbursementBatch.bucket',
      'disbursementBatch.bucketLabel',
      'disbursementBatch.bucketBatchCount',
      'disbursementBatch.bucketTotalVnd',
      'disbursementBatch.attentionTotalCount',
      'disbursementBatch.attentionTotalVnd',
      'disbursementBatch.ambiguousCount',
      'disbursementBatch.ambiguousTotalVnd',
      'disbursementBatch.failedCount',
      'disbursementBatch.failedTotalVnd',
      'disbursementBatch.partialCount',
      'disbursementBatch.partialTotalVnd',
      'disbursementBatch.stuckQueuedCount',
      'disbursementBatch.stuckSubmittingCount',
      'disbursementBatch.stuckTotalCount',
      'disbursementBatch.stuckTotalVnd',
      'disbursementBatch.maxHoursWaiting',
      'disbursementBatch.oldestBatchDate',
      'disbursementBatch.needsReview',
      'disbursementBatch.hasData',
    ]);
    for (const k of Object.keys(facts)) {
      if (!allowedDisbursementBatchKeys.has(k)) {
        delete facts[k];
      }
    }
    sourceText = `Disbursement batch attention review (period=${String(hydratedValues['disbursementBatch.period'] ?? '')}, asOfDate=${String(hydratedValues['disbursementBatch.asOfDate'] ?? '')}, bucket=${String(hydratedValues['disbursementBatch.bucket'] ?? '')}): bucketBatchCount=${String(hydratedValues['disbursementBatch.bucketBatchCount'] ?? 0)}, bucketAtRiskTotalVnd=${String(hydratedValues['disbursementBatch.bucketTotalVnd'] ?? '0')}, attentionTotalCount=${String(hydratedValues['disbursementBatch.attentionTotalCount'] ?? 0)}, attentionAtRiskTotalVnd=${String(hydratedValues['disbursementBatch.attentionTotalVnd'] ?? '0')}, ambiguousCount=${String(hydratedValues['disbursementBatch.ambiguousCount'] ?? 0)}, failedCount=${String(hydratedValues['disbursementBatch.failedCount'] ?? 0)}, partialCount=${String(hydratedValues['disbursementBatch.partialCount'] ?? 0)}, stuckQueuedCount=${String(hydratedValues['disbursementBatch.stuckQueuedCount'] ?? 0)}, stuckSubmittingCount=${String(hydratedValues['disbursementBatch.stuckSubmittingCount'] ?? 0)}, maxHoursWaiting=${String(hydratedValues['disbursementBatch.maxHoursWaiting'] ?? 0)}. Amounts represent unresolved failed/ambiguous item totals (excluding already-paid items on partial batches) and stuck batch totals. Zero vendor names, bank accounts, references, error text, or UUIDs provided. Human reviews and acts manually in Ludy Finance; zero auto-dispatch, auto-cancel, or JE posting.`;
  } else if (triggerEvent === 'sign.seal_cert.expiring_soon') {
    // Strict allowlist: keep only non-secret status, days remaining, and bucket counts
    // (excludes runKey, serials, subjects, issuers, labels, CSC URLs, credential IDs, hints, and ciphertext).
    const allowedSealCertKeys = new Set([
      'sealCert.asOfDate',
      'sealCert.period',
      'sealCert.mode',
      'sealCert.expiryStatus',
      'sealCert.daysUntilExpiry',
      'sealCert.bucket',
      'sealCert.bucketLabel',
      'sealCert.expiredCount',
      'sealCert.expiringSoonCount',
      'sealCert.sevenDayCount',
      'sealCert.fourteenDayCount',
      'sealCert.thirtyDayCount',
      'sealCert.needsReview',
      'sealCert.hasData',
    ]);
    for (const k of Object.keys(facts)) {
      if (!allowedSealCertKeys.has(k)) {
        delete facts[k];
      }
    }
    sourceText = `BYO PDF seal certificate expiry review (period=${String(hydratedValues['sealCert.period'] ?? '')}, asOfDate=${String(hydratedValues['sealCert.asOfDate'] ?? '')}, mode=${String(hydratedValues['sealCert.mode'] ?? '')}, expiryStatus=${String(hydratedValues['sealCert.expiryStatus'] ?? '')}, bucket=${String(hydratedValues['sealCert.bucket'] ?? '')}): daysUntilExpiry=${String(hydratedValues['sealCert.daysUntilExpiry'] ?? 0)}, expiredCount=${String(hydratedValues['sealCert.expiredCount'] ?? 0)}, expiringSoonCount=${String(hydratedValues['sealCert.expiringSoonCount'] ?? 0)}, sevenDayCount=${String(hydratedValues['sealCert.sevenDayCount'] ?? 0)}, fourteenDayCount=${String(hydratedValues['sealCert.fourteenDayCount'] ?? 0)}, thirtyDayCount=${String(hydratedValues['sealCert.thirtyDayCount'] ?? 0)}. Zero serials, subjects, issuers, labels, CSC URLs, credential IDs, hints, or ciphertext provided. Self-signed $0 default stays silent. Owner/admin renews manually with MFA step-up; zero auto-changes.`;
  } else if (triggerEvent === 'sign.scheduled_send.missed') {
    // Strict allowlist: keep only aggregate counts and age buckets
    // (excludes runKey, envelope titles, signer emails, envelope/user IDs, and raw error free text).
    const allowedScheduledSendKeys = new Set([
      'scheduledSend.asOfDate',
      'scheduledSend.period',
      'scheduledSend.bucket',
      'scheduledSend.bucketLabel',
      'scheduledSend.totalAffectedCount',
      'scheduledSend.missedCount',
      'scheduledSend.stuckOverdueCount',
      'scheduledSend.missedFailedCount',
      'scheduledSend.failedOtherCount',
      'scheduledSend.oldestAgeHours',
      'scheduledSend.lt24hCount',
      'scheduledSend.h24_72Count',
      'scheduledSend.d3_7Count',
      'scheduledSend.d7PlusCount',
      'scheduledSend.truncated',
      'scheduledSend.needsReview',
      'scheduledSend.hasData',
    ]);
    for (const k of Object.keys(facts)) {
      if (!allowedScheduledSendKeys.has(k)) {
        delete facts[k];
      }
    }
    sourceText = `eSign scheduled send missed/failed review (period=${String(hydratedValues['scheduledSend.period'] ?? '')}, asOfDate=${String(hydratedValues['scheduledSend.asOfDate'] ?? '')}, bucket=${String(hydratedValues['scheduledSend.bucket'] ?? '')}): totalAffectedCount=${String(hydratedValues['scheduledSend.totalAffectedCount'] ?? 0)}, missedCount=${String(hydratedValues['scheduledSend.missedCount'] ?? 0)}, stuckOverdueCount=${String(hydratedValues['scheduledSend.stuckOverdueCount'] ?? 0)}, missedFailedCount=${String(hydratedValues['scheduledSend.missedFailedCount'] ?? 0)}, failedOtherCount=${String(hydratedValues['scheduledSend.failedOtherCount'] ?? 0)}, oldestAgeHours=${String(hydratedValues['scheduledSend.oldestAgeHours'] ?? 0)}, lt24hCount=${String(hydratedValues['scheduledSend.lt24hCount'] ?? 0)}, h24_72Count=${String(hydratedValues['scheduledSend.h24_72Count'] ?? 0)}, d3_7Count=${String(hydratedValues['scheduledSend.d3_7Count'] ?? 0)}, d7PlusCount=${String(hydratedValues['scheduledSend.d7PlusCount'] ?? 0)}, truncated=${String(Boolean(hydratedValues['scheduledSend.truncated']))}. Excludes hr_contract, meeting_minutes, and retained_org_visible=false envelopes. Zero titles, signer emails, IDs/UUIDs, or error free text provided. Human-approved resend only; zero auto-send.`;
  } else if (triggerEvent === 'finance.bank.imported') {
    // Strictly aggregate counts and flags only (zero raw bank account numbers, counterparty accounts, or descriptions).
    for (const k of Object.keys(facts)) {
      if (!k.startsWith('bankImport.')) delete facts[k];
    }
    sourceText = `Bank statement import recorded: ${String(hydratedValues['bankImport.totalLines'] ?? 0)} total lines, ${String(hydratedValues['bankImport.ambiguousCount'] ?? 0)} lines needing review, ${String(hydratedValues['bankImport.conflictCount'] ?? 0)} reference conflicts (hasConflicts=${String(hydratedValues['bankImport.hasConflicts'] === true)}). Zero raw account numbers provided. Human reviews and posts in Ludy Finance.`;
  } else if (triggerEvent === 'finance.portal_list.recorded') {
    // Strictly aggregate counts and flags only (zero tax codes, filenames, error text, or GDT credentials; ADR-0036 O3).
    for (const k of Object.keys(facts)) {
      if (!k.startsWith('portalList.')) delete facts[k];
    }
    sourceText = `Human-assisted GDT portal invoice list recorded (period ${String(hydratedValues['portalList.period'] ?? '')}, direction ${String(hydratedValues['portalList.direction'] ?? 'purchase')}, status ${String(hydratedValues['portalList.status'] ?? 'done')}): ${String(hydratedValues['portalList.rowCount'] ?? 0)} rows, ${String(hydratedValues['portalList.skippedCount'] ?? 0)} skipped, ${String(hydratedValues['portalList.ownSalesCount'] ?? 0)} own sales, ${String(hydratedValues['portalList.otherBuyerCount'] ?? 0)} other buyer (hasFailed=${String(hydratedValues['portalList.hasFailed'] === true)}, needsReview=${String(hydratedValues['portalList.needsReview'] === true)}). Zero tax codes or credentials provided. Human reconciles in Ludy Finance.`;
  } else if (triggerEvent === 'kernel.proposal.original_flagged') {
    // Strictly closed boolean/enum flags only (zero raw XML prose, filenames, amounts, tax codes, or UUIDs sent to LLM).
    for (const k of Object.keys(facts)) {
      if (k !== 'original.differs' && k !== 'original.signature' && k !== 'original.needsReview') {
        delete facts[k];
      }
    }
    const rawSig = hydratedValues['original.signature'];
    const sig = rawSig === 'verified' ? 'verified' : rawSig === 'unverified' ? 'unverified' : 'none';
    const differs = hydratedValues['original.differs'] === true;
    sourceText = `Later-arriving original XML e-invoice flagged for human review (differsFromPosted=${String(differs)}, signature=${sig}). Zero raw XML text, filenames, or amounts provided. Human inspects the Inbox proposal and decides whether to reverse and re-read; ledger is untouched.`;
  } else if (triggerEvent === 'hr.probation.ending_soon') {
    // Strictly non-PII lifecycle summary context (zero names, salary, CCCD, BHXH, or bank accounts).
    sourceText = `Probation review due in ${String(hydratedValues['probation.daysLeft'] ?? 0)} days (bucket ${String(hydratedValues['probation.daysLeftBucket'] ?? 'd60')}, due date ${String(hydratedValues['probation.dueDate'] ?? '')}). Human decides in Ludy HR.`;
  } else if (triggerEvent === 'hr.contract.expiring_soon') {
    // Strictly non-PII lifecycle summary context (zero names, salary, CCCD, BHXH, or bank accounts).
    sourceText = `Fixed-term contract expiring in ${String(hydratedValues['contract.daysLeft'] ?? 0)} days (bucket ${String(hydratedValues['contract.daysLeftBucket'] ?? 'd30')}, due date ${String(hydratedValues['contract.dueDate'] ?? '')}, sequence ${String(hydratedValues['contract.fixedTermSequence'] ?? 1)}, Art. 20(2) 2-term cap reached: ${String(hydratedValues['contract.art20CapReached'] === true)}). Human renews in Ludy HR.`;
  } else if (triggerEvent === 'hr.journey.overdue') {
    // Defense-in-depth: hr.journey.overdue is confidential; never pass any field into an LLM prompt.
    for (const k of Object.keys(facts)) delete facts[k];
    sourceText = '';
  } else if (triggerEvent === 'hr.overtime.cap_warning') {
    // Defense-in-depth: hr.overtime.cap_warning is confidential; never pass any field into an LLM prompt.
    for (const k of Object.keys(facts)) delete facts[k];
    sourceText = '';
  } else if (triggerEvent === 'hr.shift.staffing_gap') {
    // Defense-in-depth: hr.shift.staffing_gap is confidential; never pass any field into an LLM prompt.
    for (const k of Object.keys(facts)) delete facts[k];
    sourceText = '';
  } else if (triggerEvent === 'hr.leave.carryover_expiring') {
    // Defense-in-depth: hr.leave.carryover_expiring is confidential; never pass any field into an LLM prompt.
    for (const k of Object.keys(facts)) delete facts[k];
    sourceText = '';
  } else if (triggerEvent === 'hr.compliance_doc.expiring_soon') {
    // Defense-in-depth: hr.compliance_doc.expiring_soon is confidential; never pass any field into an LLM prompt.
    for (const k of Object.keys(facts)) delete facts[k];
    sourceText = '';
  } else if (
    (triggerEvent === 'sign.envelope.completed' || triggerEvent === 'sign.envelope.expiring_soon') &&
    hydratedValues['envelope.confidential'] !== true &&
    hydratedValues['envelope.sourceKind'] !== 'hr_contract' &&
    hydratedValues['envelope.sourceKind'] !== 'meeting_minutes'
  ) {
    // Only non-confidential contract metadata is surfaced to Vy's renewal brief (never hr_contract/meeting_minutes).
    const sourceKind = String(hydratedValues['envelope.sourceKind'] ?? 'standalone');
    const daysLeft = hydratedValues['envelope.daysUntilExpiry'];
    facts['envelope.sourceKind'] = sourceKind;
    if (typeof daysLeft === 'number' && Number.isFinite(daysLeft)) {
      facts['envelope.daysUntilExpiry'] = daysLeft;
    }
    sourceText =
      triggerEvent === 'sign.envelope.expiring_soon'
        ? `Contract envelope (${sourceKind}) expiring in ${String(daysLeft ?? 0)} days.`
        : `Contract envelope (${sourceKind}) completed signing.`;
  } else if (triggerEvent === 'sign.envelope.attention_needed') {
    // Strictly sanitized non-confidential metadata only (zero counterparty comments, clause excerpts, titles, or PII).
    for (const k of Object.keys(facts)) {
      if (
        k !== 'envelope.sourceKind' &&
        k !== 'envelope.reason' &&
        k !== 'envelope.openChangeRequestCount' &&
        k !== 'envelope.daysSinceEvent' &&
        k !== 'envelope.bucket'
      ) {
        delete facts[k];
      }
    }
    const sourceKind = String(hydratedValues['envelope.sourceKind'] ?? 'standalone');
    if (
      hydratedValues['envelope.confidential'] === true ||
      sourceKind === 'hr_contract' ||
      sourceKind === 'meeting_minutes'
    ) {
      for (const k of Object.keys(facts)) delete facts[k];
      sourceText = '';
    } else {
      const reason = String(hydratedValues['envelope.reason'] ?? 'declined');
      const openCount = Number(hydratedValues['envelope.openChangeRequestCount'] ?? 0);
      const daysSince = Number(hydratedValues['envelope.daysSinceEvent'] ?? 0);
      const bucket = String(hydratedValues['envelope.bucket'] ?? '');
      facts['envelope.sourceKind'] = sourceKind;
      facts['envelope.reason'] = reason;
      facts['envelope.openChangeRequestCount'] = Number.isFinite(openCount) ? openCount : 0;
      facts['envelope.daysSinceEvent'] = Number.isFinite(daysSince) ? daysSince : 0;
      facts['envelope.bucket'] = bucket;
      sourceText =
        reason === 'stuck_viewed'
          ? `Contract envelope (${sourceKind}) was viewed at least ${SIGN_STUCK_VIEWED_HOURS} hours ago without signing (daysSinceEvent: ${String(facts['envelope.daysSinceEvent'])}, bucket: ${bucket}). Zero counterparty names, emails, comments, or titles provided.`
          : `Contract envelope (${sourceKind}) needs attention (reason: ${reason}, openChangeRequests: ${String(facts['envelope.openChangeRequestCount'])}, daysSinceEvent: ${String(facts['envelope.daysSinceEvent'])}, bucket: ${bucket}). Zero counterparty comments or clause excerpts provided.`;
    }
  } else if (
    triggerEvent === 'sign.obligation.renewal_due' &&
    hydratedValues['envelope.confidential'] !== true &&
    hydratedValues['envelope.sourceKind'] !== 'hr_contract' &&
    hydratedValues['envelope.sourceKind'] !== 'meeting_minutes'
  ) {
    // Strictly sanitized non-confidential renewal metadata only (zero counterparty name, amount, or PII).
    const sourceKind = String(hydratedValues['envelope.sourceKind'] ?? 'standalone');
    const daysLeft = hydratedValues['obligation.daysUntilRenewal'];
    const bucket = String(hydratedValues['obligation.bucket'] ?? 'd30');
    const expiryDate = String(hydratedValues['obligation.expiryDate'] ?? '');
    facts['envelope.sourceKind'] = sourceKind;
    facts['obligation.bucket'] = bucket;
    if (expiryDate) facts['obligation.expiryDate'] = expiryDate;
    if (typeof daysLeft === 'number' && Number.isFinite(daysLeft)) {
      facts['obligation.daysUntilRenewal'] = daysLeft;
    }
    if (typeof hydratedValues['obligation.autoRenew'] === 'boolean') {
      facts['obligation.autoRenew'] = hydratedValues['obligation.autoRenew'];
    }
    if (typeof hydratedValues['obligation.renewalNoticeDays'] === 'number') {
      facts['obligation.renewalNoticeDays'] = hydratedValues['obligation.renewalNoticeDays'];
    }
    sourceText = `Signed contract renewal due (${sourceKind}, bucket ${bucket}, ${String(daysLeft ?? 0)} days remaining).`;
  } else if (
    triggerEvent === 'sign.installment.due' &&
    hydratedValues['envelope.confidential'] !== true &&
    hydratedValues['envelope.sourceKind'] !== 'hr_contract' &&
    hydratedValues['envelope.sourceKind'] !== 'meeting_minutes'
  ) {
    // Strictly sanitized non-confidential installment metadata only (zero counterparty name, email, or memo token).
    const sourceKind = String(hydratedValues['envelope.sourceKind'] ?? 'standalone');
    const envelopeStatus =
      typeof hydratedValues['envelope.status'] === 'string'
        ? hydratedValues['envelope.status'].trim().toLowerCase()
        : '';
    const seq = hydratedValues['installment.seq'];
    const amount = String(hydratedValues['installment.amount'] ?? '0');
    const currency = String(hydratedValues['installment.currency'] ?? 'VND');
    const dueDate = String(hydratedValues['installment.dueDate'] ?? '');
    const bucket = String(hydratedValues['installment.bucket'] ?? 'd7');
    const overdueDays = hydratedValues['installment.overdueDays'];
    facts['envelope.sourceKind'] = sourceKind;
    if (envelopeStatus) {
      facts['envelope.status'] = envelopeStatus;
    }
    facts['installment.bucket'] = bucket;
    facts['installment.amount'] = amount;
    facts['installment.currency'] = currency;
    if (dueDate) facts['installment.dueDate'] = dueDate;
    if (typeof seq === 'number' && Number.isFinite(seq)) {
      facts['installment.seq'] = seq;
    }
    if (typeof overdueDays === 'number' && Number.isFinite(overdueDays)) {
      facts['installment.overdueDays'] = overdueDays;
    }
    const contractLabel = envelopeStatus === 'completed' ? 'Signed contract' : 'Contract';
    sourceText = `${contractLabel} installment #${String(seq ?? 1)} due (${sourceKind}, bucket ${bucket}, amount ${amount} ${currency}, due ${dueDate}, overdue ${String(overdueDays ?? 0)} days).`;
  }

  return { sourceText, facts, sourceMessageSeq };
}

export const flowAiPreflight = defineCommand({
  name: 'kernel.flow.ai_preflight',
  input: z.strictObject({
    runId: zId,
    stepIndex: z.number().int().min(0).max(FLOW_LIMITS.MAX_STEPS_PER_FLOW - 1),
    rawPayload: z.record(z.string(), z.unknown()).default({}),
  }),
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  target: (input) => ({ type: 'kernel.automation_flow_run', id: input.runId }),
  handler: async (ctx, input): Promise<FlowAiPreflightResult> => {
    if (ctx.actor.type !== 'system') {
      throw new DomainError('FORBIDDEN', 403, 'Only the system actor may run flow AI preflight');
    }
    // Lock the run row FOR UPDATE so concurrent AI workers for the same (runId, stepIndex)
    // serialize and at most one can claim the step and invoke/bill the LLM (#13631).
    const run = await ctx.trx
      .selectFrom('ludy_kernel.automation_flow_run')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.runId)
      .forUpdate()
      .executeTakeFirst();
    if (!run) {
      return { proceed: false, reasonCode: 'RUN_NOT_WAITING_AI' };
    }
    // Crash-recovery: if this AI step already committed to 'queued' at next_step_index = stepIndex + 1
    // (e.g. boss.send back to automationFlowRun failed), tell the AI worker to re-enqueue dispatch without re-running AI.
    if (run.status === 'queued' && run.next_step_index === input.stepIndex + 1) {
      return {
        proceed: false,
        reasonCode: 'ALREADY_RECORDED',
        resumeDispatch: {
          flowId: run.flow_id,
          idempotencyKey: run.idempotency_key,
          triggerEventId: run.trigger_event_id,
          triggerEventType: run.trigger_event_type as FlowTriggerEvent,
        },
      };
    }
    if (run.status !== 'waiting_ai' || run.next_step_index !== input.stepIndex) {
      return { proceed: false, reasonCode: 'RUN_NOT_WAITING_AI' };
    }

    const existingStepClaim = await ctx.trx
      .selectFrom('ludy_kernel.automation_flow_step_run')
      .select(['id', 'status', 'started_at'])
      .where('org_id', '=', ctx.orgId)
      .where('run_id', '=', run.id)
      .where('step_index', '=', input.stepIndex)
      .executeTakeFirst();
    if (existingStepClaim) {
      if (TERMINAL_STEP_STATUSES.has(existingStepClaim.status)) {
        return { proceed: false, reasonCode: 'ALREADY_RECORDED' };
      }
      if (
        existingStepClaim.status === 'running' &&
        new Date(existingStepClaim.started_at).getTime() + FLOW_LIMITS.LEASE_SECONDS * 1000 > ctx.now.getTime()
      ) {
        return { proceed: false, reasonCode: 'AI_STEP_CLAIM_ACTIVE' };
      }
    }

    const terminateWaitingRun = async (
      status: 'blocked' | 'skipped' | 'failed',
      reasonCode: string,
      pauseReason?: 'actor_permission_lost' | 'consecutive_failures',
    ): Promise<FlowAiPreflightResult> => {
      if (existingStepClaim?.status === 'running') {
        await ctx.trx
          .updateTable('ludy_kernel.automation_flow_step_run')
          .set({
            execution_mode: 'skipped',
            status: 'skipped',
            error_code: reasonCode,
            finished_at: ctx.now,
          })
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', existingStepClaim.id)
          .execute();
      }
      await ctx.trx
        .updateTable('ludy_kernel.automation_flow_run')
        .set({
          status,
          reason_code: reasonCode,
          lease_expires_at: null,
          updated_at: ctx.now,
          finished_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', run.id)
        .execute();
      if (pauseReason) {
        await autoPauseAndAlert(ctx, run.flow_id, run.id, pauseReason);
      }
      ctx.audit({
        flow_id: run.flow_id,
        run_id: run.id,
        status,
        reason_code: reasonCode,
        step_index: input.stepIndex,
      });
      return { proceed: false, reasonCode };
    };

    const flow = await ctx.trx
      .selectFrom('ludy_kernel.automation_flow')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', run.flow_id)
      .executeTakeFirst();
    if (!flow || flow.status !== 'enabled' || flow.version !== run.flow_version || flow.enabled_by !== run.acting_user_id) {
      return terminateWaitingRun('skipped', 'FLOW_STATE_CHANGED');
    }
    const actorCtx = await loadAutomationActorContext(ctx, run.acting_user_id);
    const actorOk =
      actorCtx !== null &&
      actorCtx.activeMember &&
      actorCtx.accountActive &&
      (actorCtx.role === 'owner' || actorCtx.role === 'admin') &&
      (flow.legal_entity_id === null || actorHasEntityAccess(actorCtx, flow.legal_entity_id));
    if (!actorOk || !actorCtx) {
      return terminateWaitingRun('blocked', 'ACTOR_REVOKED', 'actor_permission_lost');
    }

    let offApps: readonly string[] | null = null;
    for (const mod of flow.required_modules) {
      if (mod === 'kernel') continue;
      if (ctx.appEnabled) {
        if (!(await ctx.appEnabled(mod))) return terminateWaitingRun('skipped', 'MODULE_DISABLED');
      } else {
        if (offApps === null) offApps = await offAppsOf(ctx.trx, ctx.orgId);
        if (!ctx.installed(mod) || offApps.includes(mod)) return terminateWaitingRun('skipped', 'MODULE_DISABLED');
      }
    }

    const parsedSteps = zFlowSteps.safeParse(flow.steps);
    if (!parsedSteps.success) return terminateWaitingRun('failed', 'INVALID_FLOW_STEPS');
    const step = parsedSteps.data[input.stepIndex];
    if (!step || step.kind !== 'ai') return terminateWaitingRun('failed', 'STEP_NOT_AI');

    const triggerEvent = run.trigger_event_type as FlowTriggerEvent;
    const triggerModule = FLOW_TRIGGER_SPECS[triggerEvent].module;
    const domainCoworker: CoworkerKey = COWORKER_BY_MODULE[triggerModule] ?? 'gm';
    const coworkerKey = resolveStepCoworkerKey(step.config, triggerModule);
    const coworkerModules = Array.from(
      new Set([...(COWORKER_MODULES_MAP[coworkerKey] ?? ['kernel']), ...(COWORKER_MODULES_MAP[domainCoworker] ?? [])]),
    );
    const resolvedStepCoworker = await resolveCanonicalAgentTargets(ctx.trx, ctx.orgId, coworkerKey);
    const resolvedDomainCoworker =
      domainCoworker !== coworkerKey && (PAID_COWORKER_KEYS as ReadonlySet<string>).has(domainCoworker)
        ? await resolveCanonicalAgentTargets(ctx.trx, ctx.orgId, domainCoworker)
        : null;
    const agentTargets = Array.from(
      new Set([...resolvedStepCoworker.targets, ...(resolvedDomainCoworker?.targets ?? [])]),
    );
    const primaryAgentId = resolvedStepCoworker.primaryAgentId ?? resolvedDomainCoworker?.primaryAgentId ?? null;
    const entitlementBlocked =
      resolvedStepCoworker.entitlementBlocked || (resolvedDomainCoworker?.entitlementBlocked ?? false);
    const killSwitch = await checkFourLevelKillSwitch(
      ctx.trx,
      ctx.orgId,
      triggerModule,
      coworkerModules,
      agentTargets,
    );

    const normalizedRef = normalizeTriggerEvent(triggerEvent, input.rawPayload);
    const taxDeadlineCandidate =
      triggerEvent === 'finance.tax_deadline.approaching'
        ? await fetchTaxDeadlineCandidateForDispatch(
            ctx,
            normalizedRef,
            actorCtx,
            flow.legal_entity_id,
          )
        : undefined;
    const payableOverdueCandidate =
      triggerEvent === 'finance.payable.overdue'
        ? await fetchPayableOverdueCandidateForDispatch(
            ctx,
            normalizedRef,
            actorCtx,
            flow.legal_entity_id,
            asRecord(flow.trigger_config),
          )
        : undefined;
    const advanceOverdueCandidate =
      triggerEvent === 'finance.advance.overdue'
        ? await fetchAdvanceOverdueCandidateForDispatch(
            ctx,
            normalizedRef,
            actorCtx,
            flow.legal_entity_id,
            asRecord(flow.trigger_config),
          )
        : undefined;
    const bankBalanceMismatchCandidate =
      triggerEvent === 'finance.bank.balance_mismatch'
        ? await fetchBankBalanceMismatchCandidateForDispatch(
            ctx,
            normalizedRef,
            actorCtx,
            flow.legal_entity_id,
          )
        : undefined;
    const stockLowCandidate =
      triggerEvent === 'finance.stock.low'
        ? await fetchStockLowCandidateForDispatch(
            ctx,
            normalizedRef,
            actorCtx,
            flow.legal_entity_id,
            asRecord(flow.trigger_config),
          )
        : undefined;
    const fxRevaluationCandidate =
      triggerEvent === 'finance.fx.revaluation_due'
        ? await fetchFxRevaluationCandidateForDispatch(
            ctx,
            normalizedRef,
            actorCtx,
            flow.legal_entity_id,
          )
        : undefined;
    const depreciationDueCandidate =
      triggerEvent === 'finance.depreciation.due'
        ? await fetchDepreciationDueCandidateForDispatch(
            ctx,
            normalizedRef,
            actorCtx,
            flow.legal_entity_id,
          )
        : undefined;
    const recurringSalesDueCandidate =
      triggerEvent === 'finance.recurring_sales.due'
        ? await fetchRecurringSalesDueCandidateForDispatch(
            ctx,
            normalizedRef,
            actorCtx,
            flow.legal_entity_id,
            asRecord(flow.trigger_config),
          )
        : undefined;
    const stockLotExpiringCandidate =
      triggerEvent === 'finance.stock_lot.expiring_soon'
        ? await fetchStockLotExpiringCandidateForDispatch(
            ctx,
            normalizedRef,
            actorCtx,
            flow.legal_entity_id,
            asRecord(flow.trigger_config),
          )
        : undefined;
    const fctUnassessedCandidate =
      triggerEvent === 'finance.fct.unassessed_due'
        ? await fetchFctUnassessedCandidateForDispatch(
            ctx,
            normalizedRef,
            actorCtx,
            flow.legal_entity_id,
          )
        : undefined;
    const missingInvoicesCandidate =
      triggerEvent === 'finance.missing_invoices.detected'
        ? await fetchMissingInvoicesCandidateForDispatch(
            ctx,
            normalizedRef,
            actorCtx,
            flow.legal_entity_id,
          )
        : undefined;
    const documentRequestOverdueCandidate =
      triggerEvent === 'finance.document_request.overdue'
        ? await fetchDocumentRequestOverdueCandidateForDispatch(
            ctx,
            normalizedRef,
            actorCtx,
            flow.legal_entity_id,
          )
        : undefined;
    const balanceConfirmationDisputedCandidate =
      triggerEvent === 'finance.balance_confirmation.disputed_unhandled'
        ? await fetchBalanceConfirmationDisputedCandidateForDispatch(
            ctx,
            normalizedRef,
            actorCtx,
            flow.legal_entity_id,
          )
        : undefined;
    const einvoiceNoticePendingCandidate =
      triggerEvent === 'finance.einvoice_notice.pending_followup'
        ? await fetchEinvoiceNoticePendingCandidateForDispatch(
            ctx,
            normalizedRef,
            actorCtx,
            flow.legal_entity_id,
          )
        : undefined;
    const misaAmisPushAttentionCandidate =
      triggerEvent === 'finance.misa_amis_push.attention_needed'
        ? await fetchMisaAmisPushAttentionCandidateForDispatch(
            ctx,
            normalizedRef,
            actorCtx,
            flow.legal_entity_id,
          )
        : undefined;
    const bankFeedSyncAttentionCandidate =
      triggerEvent === 'finance.bank_feed.sync_attention'
        ? await fetchBankFeedSyncAttentionCandidateForDispatch(
            ctx,
            normalizedRef,
            actorCtx,
            flow.legal_entity_id,
          )
        : undefined;
    const einvoiceDraftHealthCandidate =
      triggerEvent === 'finance.einvoice_draft.stuck_or_failed'
        ? await fetchEinvoiceDraftHealthCandidateForDispatch(
            ctx,
            normalizedRef,
            actorCtx,
            flow.legal_entity_id,
          )
        : undefined;
    const stockCountDraftOverdueCandidate =
      triggerEvent === 'finance.stock_count.draft_overdue'
        ? await fetchStockCountDraftOverdueCandidateForDispatch(
            ctx,
            normalizedRef,
            actorCtx,
            flow.legal_entity_id,
          )
        : undefined;
    const disbursementBatchAttentionCandidate =
      triggerEvent === 'finance.disbursement_batch.attention_needed'
        ? await fetchDisbursementBatchAttentionCandidateForDispatch(
            ctx,
            normalizedRef,
            actorCtx,
            flow.legal_entity_id,
          )
        : undefined;
    const sealCertExpiringCandidate =
      triggerEvent === 'sign.seal_cert.expiring_soon'
        ? await fetchSealCertExpiringCandidateForDispatch(
            ctx,
            normalizedRef,
            actorCtx,
            flow.legal_entity_id,
          )
        : undefined;
    const scheduledSendMissedCandidate =
      triggerEvent === 'sign.scheduled_send.missed'
        ? await fetchScheduledSendMissedCandidateForDispatch(
            ctx,
            normalizedRef,
            actorCtx,
            flow.legal_entity_id,
          )
        : undefined;
    const hydrated = await hydrateTriggerSnapshot(
      ctx.trx,
      ctx.orgId,
      triggerEvent,
      normalizedRef,
      actorCtx,
      flow.legal_entity_id,
      ctx.now,
      {
        flowId: run.flow_id,
        currentIdempotencyKey: run.idempotency_key,
        triggerConfig: asRecord(flow.trigger_config),
        ...(taxDeadlineCandidate !== undefined ? { taxDeadlineCandidate } : {}),
        ...(payableOverdueCandidate !== undefined ? { payableOverdueCandidate } : {}),
        ...(advanceOverdueCandidate !== undefined ? { advanceOverdueCandidate } : {}),
        ...(bankBalanceMismatchCandidate !== undefined ? { bankBalanceMismatchCandidate } : {}),
        ...(stockLowCandidate !== undefined ? { stockLowCandidate } : {}),
        ...(fxRevaluationCandidate !== undefined ? { fxRevaluationCandidate } : {}),
        ...(depreciationDueCandidate !== undefined ? { depreciationDueCandidate } : {}),
        ...(recurringSalesDueCandidate !== undefined ? { recurringSalesDueCandidate } : {}),
        ...(stockLotExpiringCandidate !== undefined ? { stockLotExpiringCandidate } : {}),
        ...(fctUnassessedCandidate !== undefined ? { fctUnassessedCandidate } : {}),
        ...(missingInvoicesCandidate !== undefined ? { missingInvoicesCandidate } : {}),
        ...(documentRequestOverdueCandidate !== undefined ? { documentRequestOverdueCandidate } : {}),
        ...(balanceConfirmationDisputedCandidate !== undefined ? { balanceConfirmationDisputedCandidate } : {}),
        ...(einvoiceNoticePendingCandidate !== undefined ? { einvoiceNoticePendingCandidate } : {}),
        ...(misaAmisPushAttentionCandidate !== undefined ? { misaAmisPushAttentionCandidate } : {}),
        ...(bankFeedSyncAttentionCandidate !== undefined ? { bankFeedSyncAttentionCandidate } : {}),
        ...(einvoiceDraftHealthCandidate !== undefined ? { einvoiceDraftHealthCandidate } : {}),
        ...(stockCountDraftOverdueCandidate !== undefined ? { stockCountDraftOverdueCandidate } : {}),
        ...(disbursementBatchAttentionCandidate !== undefined ? { disbursementBatchAttentionCandidate } : {}),
        ...(sealCertExpiringCandidate !== undefined ? { sealCertExpiringCandidate } : {}),
        ...(scheduledSendMissedCandidate !== undefined ? { scheduledSendMissedCandidate } : {}),
      },
    );
    if (!hydrated.ok) {
      return terminateWaitingRun('blocked', hydrated.reasonCode);
    }

    const priorSteps = await ctx.trx
      .selectFrom('ludy_kernel.automation_flow_step_run')
      .select(['step_id', 'output_summary', 'tainted_output'])
      .where('org_id', '=', ctx.orgId)
      .where('run_id', '=', run.id)
      .orderBy('step_index', 'asc')
      .execute();
    const stepOutputs = new Map<string, Map<string, unknown>>();
    const taintedStepIds = new Set<string>();
    for (const ps of priorSteps) {
      stepOutputs.set(ps.step_id, new Map(Object.entries(asRecord(ps.output_summary))));
      if (ps.tainted_output) taintedStepIds.add(ps.step_id);
    }
    const snapshot: FlowSnapshotContext = {
      trigger: new Map(Object.entries(hydrated.values)),
      steps: stepOutputs,
    };

    const convSetting =
      triggerEvent === 'kernel.conversation.inbound_recorded'
        ? await ctx.trx
            .selectFrom('ludy_kernel.conversation_setting')
            .select('auto_draft')
            .where('org_id', '=', ctx.orgId)
            .executeTakeFirst()
        : undefined;
    const autoDraftBlocked =
      triggerEvent === 'kernel.conversation.inbound_recorded' && convSetting?.auto_draft === false;

    const aiCtx = await collectTriggerAiContext(
      ctx.trx,
      ctx.orgId,
      triggerEvent,
      normalizedRef,
      hydrated.values,
      hydrated.confidential,
      autoDraftBlocked,
    );
    const aiSnapshot: FlowSnapshotContext = {
      trigger: new Map<string, unknown>(Object.entries(aiCtx.facts)),
      steps: stepOutputs,
    };
    const configSourceText =
      !hydrated.confidential &&
      !autoDraftBlocked &&
      triggerEvent !== 'finance.bank.balance_mismatch' &&
      triggerEvent !== 'finance.stock.low' &&
      triggerEvent !== 'finance.advance.overdue' &&
      triggerEvent !== 'finance.fx.revaluation_due' &&
      triggerEvent !== 'finance.depreciation.due' &&
      triggerEvent !== 'finance.recurring_sales.due' &&
      triggerEvent !== 'finance.stock_lot.expiring_soon' &&
      triggerEvent !== 'finance.fct.unassessed_due' &&
      triggerEvent !== 'finance.missing_invoices.detected' &&
      triggerEvent !== 'finance.document_request.overdue' &&
      triggerEvent !== 'finance.balance_confirmation.disputed_unhandled' &&
      triggerEvent !== 'finance.einvoice_notice.pending_followup' &&
      triggerEvent !== 'finance.misa_amis_push.attention_needed' &&
      triggerEvent !== 'finance.bank_feed.sync_attention' &&
      triggerEvent !== 'finance.einvoice_draft.stuck_or_failed' &&
      triggerEvent !== 'finance.stock_count.draft_overdue' &&
      triggerEvent !== 'finance.disbursement_batch.attention_needed' &&
      triggerEvent !== 'sign.seal_cert.expiring_soon' &&
      triggerEvent !== 'sign.scheduled_send.missed' &&
      typeof step.config.sourceText === 'string' &&
      step.config.sourceText.trim().length > 0
        ? resolveStepString(step.config.sourceText, aiSnapshot, taintedStepIds, 4000).value
        : aiCtx.sourceText;
    const language: 'vi' | 'en' = step.config.language === 'en' ? 'en' : 'vi';
    const instruction =
      typeof step.config.instruction === 'string' && step.config.instruction.trim().length > 0
        ? step.config.instruction.trim().slice(0, 400)
        : undefined;

    let request: FlowAiPreflightRequestPayload;
    let fallbackTainted = false;
    switch (step.actionType as FlowAiAction) {
      case 'ai.classify': {
        const rawLabels = Array.isArray(step.config.allowedLabels)
          ? step.config.allowedLabels.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).slice(0, 10)
          : ['sales', 'support', 'billing', 'general'];
        request = {
          kind: 'ai.classify',
          language,
          allowedLabels: rawLabels.length > 0 ? rawLabels : ['general'],
          sourceText: configSourceText,
          ...(instruction ? { instruction } : {}),
          ...(typeof step.config.fallbackLabel === 'string' ? { fallbackLabel: step.config.fallbackLabel } : {}),
        };
        break;
      }
      case 'ai.extract': {
        const rawFields = Array.isArray(step.config.fields)
          ? step.config.fields
              .filter(
                (f): f is { key: string; description?: string } =>
                  Boolean(f && typeof f === 'object' && typeof (f as { key?: unknown }).key === 'string'),
              )
              .slice(0, 8)
          : [];
        // Deterministic extraction parses raw customer/inbound text directly, so extracted values remain tainted.
        fallbackTainted = configSourceText.trim().length > 0;
        request = {
          kind: 'ai.extract',
          language,
          fields: rawFields,
          sourceText: configSourceText,
          ...(instruction ? { instruction } : {}),
        };
        break;
      }
      case 'ai.summarize': {
        const resolvedFallback =
          typeof step.config.fallbackText === 'string' && step.config.fallbackText.trim().length > 0
            ? resolveStepString(step.config.fallbackText, snapshot, taintedStepIds, 600)
            : undefined;
        const fallbackText =
          resolvedFallback && resolvedFallback.value.trim().length > 0
            ? resolvedFallback.value
            : triggerEvent === 'finance.payable.overdue'
              ? flowPayableOverdueFallbackSummary(snapshot.trigger, language)
              : triggerEvent === 'finance.advance.overdue'
                ? flowAdvanceOverdueFallbackSummary(snapshot.trigger, language)
                : triggerEvent === 'kernel.proposal.original_flagged'
                  ? flowOriginalFlaggedFallbackSummary(snapshot.trigger, language)
                  : triggerEvent === 'finance.bank.balance_mismatch'
                    ? flowBankBalanceMismatchFallbackSummary(snapshot.trigger, language)
                    : triggerEvent === 'finance.stock.low'
                      ? flowStockLowFallbackSummary(snapshot.trigger, language)
                      : triggerEvent === 'finance.fx.revaluation_due'
                        ? flowFxRevaluationFallbackSummary(snapshot.trigger, language)
                        : triggerEvent === 'finance.depreciation.due'
                          ? flowDepreciationDueFallbackSummary(snapshot.trigger, language)
                          : triggerEvent === 'finance.recurring_sales.due'
                            ? flowRecurringSalesDueFallbackSummary(snapshot.trigger, language)
                            : triggerEvent === 'finance.stock_lot.expiring_soon'
                              ? flowStockLotExpiringFallbackSummary(snapshot.trigger, language)
                              : triggerEvent === 'finance.fct.unassessed_due'
                                ? flowFctUnassessedFallbackSummary(snapshot.trigger, language)
                                : triggerEvent === 'finance.missing_invoices.detected'
                                  ? flowMissingInvoicesFallbackSummary(snapshot.trigger, language)
                                  : triggerEvent === 'finance.document_request.overdue'
                                    ? flowDocumentRequestOverdueFallbackSummary(snapshot.trigger, language)
                                    : triggerEvent === 'finance.balance_confirmation.disputed_unhandled'
                                      ? flowBalanceConfirmationDisputedFallbackSummary(snapshot.trigger, language)
                                      : triggerEvent === 'finance.einvoice_notice.pending_followup'
                                        ? flowEinvoiceNoticePendingFallbackSummary(snapshot.trigger, language)
                                        : triggerEvent === 'finance.misa_amis_push.attention_needed'
                                          ? flowMisaAmisPushAttentionFallbackSummary(snapshot.trigger, language)
                                          : triggerEvent === 'finance.bank_feed.sync_attention'
                                            ? flowBankFeedSyncAttentionFallbackSummary(snapshot.trigger, language)
                                            : triggerEvent === 'finance.einvoice_draft.stuck_or_failed'
                                              ? flowEinvoiceDraftHealthFallbackSummary(snapshot.trigger, language)
                                              : triggerEvent === 'finance.stock_count.draft_overdue'
                                                ? flowStockCountDraftOverdueFallbackSummary(snapshot.trigger, language)
                                                : triggerEvent === 'finance.disbursement_batch.attention_needed'
                                                  ? flowDisbursementBatchAttentionFallbackSummary(snapshot.trigger, language)
                                              : triggerEvent === 'sign.seal_cert.expiring_soon'
                                      ? flowSealCertExpiringFallbackSummary(snapshot.trigger, language)
                                      : triggerEvent === 'sign.scheduled_send.missed'
                                        ? flowScheduledSendMissedFallbackSummary(snapshot.trigger, language)
                                        : undefined;
        fallbackTainted =
          triggerEvent === 'finance.payable.overdue' ||
          triggerEvent === 'finance.advance.overdue' ||
          triggerEvent === 'kernel.proposal.original_flagged' ||
          triggerEvent === 'finance.bank.balance_mismatch' ||
          triggerEvent === 'finance.stock.low' ||
          triggerEvent === 'finance.fx.revaluation_due' ||
          triggerEvent === 'finance.depreciation.due' ||
          triggerEvent === 'finance.recurring_sales.due' ||
          triggerEvent === 'finance.stock_lot.expiring_soon' ||
          triggerEvent === 'finance.fct.unassessed_due' ||
          triggerEvent === 'finance.missing_invoices.detected' ||
          triggerEvent === 'finance.document_request.overdue' ||
          triggerEvent === 'finance.balance_confirmation.disputed_unhandled' ||
          triggerEvent === 'finance.einvoice_notice.pending_followup' ||
          triggerEvent === 'finance.misa_amis_push.attention_needed' ||
          triggerEvent === 'finance.bank_feed.sync_attention' ||
          triggerEvent === 'finance.einvoice_draft.stuck_or_failed' ||
          triggerEvent === 'finance.stock_count.draft_overdue' ||
          triggerEvent === 'finance.disbursement_batch.attention_needed' ||
          triggerEvent === 'sign.seal_cert.expiring_soon' ||
          triggerEvent === 'sign.scheduled_send.missed'
            ? Boolean(resolvedFallback?.tainted)
            : fallbackText
              ? resolvedFallback!.tainted
              : configSourceText.trim().length > 0;
        request = {
          kind: 'ai.summarize',
          language,
          ...(step.config.purpose === 'renewal_brief' ? { purpose: 'renewal_brief' as const } : {}),
          sourceText: configSourceText,
          facts: aiCtx.facts,
          ...(instruction ? { instruction } : {}),
          ...(fallbackText ? { fallbackText } : {}),
        };
        break;
      }
      case 'ai.draft': {
        const validPurposes = new Set([
          'payment_reminder',
          'inbound_reply',
          'deal_followup',
          'internal_note',
          'sign_installment_reminder',
          'generic',
        ]);
        const purpose =
          typeof step.config.purpose === 'string' && validPurposes.has(step.config.purpose)
            ? (step.config.purpose as
                | 'payment_reminder'
                | 'inbound_reply'
                | 'deal_followup'
                | 'internal_note'
                | 'sign_installment_reminder'
                | 'generic')
            : 'generic';
        const resolvedFallbackBody =
          typeof step.config.fallbackBody === 'string' && step.config.fallbackBody.trim().length > 0
            ? resolveStepString(step.config.fallbackBody, snapshot, taintedStepIds, 1500)
            : typeof step.config.fallbackText === 'string' && step.config.fallbackText.trim().length > 0
              ? resolveStepString(step.config.fallbackText, snapshot, taintedStepIds, 1500)
              : undefined;
        const resolvedFallbackSubject =
          typeof step.config.fallbackSubject === 'string' && step.config.fallbackSubject.trim().length > 0
            ? resolveStepString(step.config.fallbackSubject, snapshot, taintedStepIds, 140)
            : undefined;
        fallbackTainted = Boolean(resolvedFallbackBody?.tainted || resolvedFallbackSubject?.tainted);
        const fallbackBody = resolvedFallbackBody?.value;
        const fallbackSubject = resolvedFallbackSubject?.value;
        request = {
          kind: 'ai.draft',
          language,
          purpose,
          sourceText: configSourceText,
          facts: aiCtx.facts,
          ...(instruction ? { instruction } : {}),
          includeSubject: step.config.includeSubject === true,
          forbidNewNumbers: step.config.forbidNewNumbers !== false,
          ...(fallbackSubject ? { fallbackSubject } : {}),
          ...(fallbackBody ? { fallbackBody } : {}),
        };
        break;
      }
    }

    // Atomically record or reclaim the in-flight AI step lease BEFORE returning proceed: true so no
    // concurrent worker can invoke/bill the LLM for the same (run_id, step_index) (#13631).
    const aiClaimLeaseUntil = new Date(ctx.now.getTime() + FLOW_LIMITS.LEASE_SECONDS * 1000);
    if (existingStepClaim) {
      await ctx.trx
        .updateTable('ludy_kernel.automation_flow_step_run')
        .set({
          execution_mode: 'ai_executed',
          status: 'running',
          ai_step_id: null,
          error_code: null,
          started_at: ctx.now,
          finished_at: null,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', existingStepClaim.id)
        .execute();
    } else {
      await ctx.trx
        .insertInto('ludy_kernel.automation_flow_step_run')
        .values({
          org_id: ctx.orgId,
          run_id: run.id,
          step_index: input.stepIndex,
          step_id: step.id,
          step_kind: step.kind,
          action_type: step.actionType,
          risk_tier: 'R0',
          execution_mode: 'ai_executed',
          status: 'running',
          tainted_output: true,
          target_command: null,
          step_idempotency_key: `flow:${run.id}:step:${input.stepIndex}`,
          proposal_id: null,
          ai_step_id: null,
          input_summary: serializeStepSummary({ actionType: step.actionType }, hydrated.confidential),
          output_summary: '{}',
          error_code: null,
          started_at: ctx.now,
          finished_at: null,
        })
        .execute();
    }
    await ctx.trx
      .updateTable('ludy_kernel.automation_flow_run')
      .set({
        lease_expires_at: aiClaimLeaseUntil,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', run.id)
      .execute();

    return {
      proceed: true,
      flowId: flow.id,
      runId: run.id,
      stepIndex: input.stepIndex,
      stepId: step.id,
      actionType: step.actionType as FlowAiAction,
      idempotencyKey: run.idempotency_key,
      triggerEventId: run.trigger_event_id,
      triggerEventType: triggerEvent,
      onAiUnavailable: step.onAiUnavailable ?? 'use_deterministic_fallback',
      killSwitchBlocked: killSwitch.blocked,
      killSwitchLevel: killSwitch.level,
      entitlementBlocked,
      confidentialBlocked: hydrated.confidential,
      autoDraftBlocked,
      fallbackTainted,
      effectiveModule: triggerModule,
      resolvedAgentId: primaryAgentId,
      sourceMessageSeq: aiCtx.sourceMessageSeq,
      claimStartedAt: ctx.now.toISOString(),
      request,
    };
  },
});

export interface FlowRecordAiStepResult {
  readonly resume: boolean;
  readonly flowId?: string;
  readonly idempotencyKey?: string;
  readonly triggerEventId?: string;
  readonly triggerEventType?: FlowTriggerEvent;
}

export const flowRecordAiStep = defineCommand({
  name: 'kernel.flow.record_ai_step',
  input: z.strictObject({
    runId: zId,
    stepIndex: z.number().int().min(0).max(FLOW_LIMITS.MAX_STEPS_PER_FLOW - 1),
    executionMode: z.enum(['ai_executed', 'ai_fallback', 'skipped']),
    status: z.enum(['succeeded', 'skipped', 'failed', 'refused']),
    taintedOutput: z.boolean(),
    aiStepId: zId.nullable().optional(),
    outputSummary: z.record(z.string(), z.unknown()).default({}),
    tokensIn: z.number().int().min(0).default(0),
    tokensOut: z.number().int().min(0).default(0),
    errorCode: z.string().regex(/^[A-Z0-9_]{1,64}$/).nullable().optional(),
    stopRun: z.boolean().default(false),
    confidential: z.boolean().optional(),
    claimStartedAt: z.string().max(64).optional(),
  }),
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  target: (input) => ({ type: 'kernel.automation_flow_run', id: input.runId }),
  handler: async (ctx, input): Promise<FlowRecordAiStepResult> => {
    if (ctx.actor.type !== 'system') {
      throw new DomainError('FORBIDDEN', 403, 'Only the system actor may record flow AI steps');
    }
    const run = await ctx.trx
      .selectFrom('ludy_kernel.automation_flow_run')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.runId)
      .forUpdate()
      .executeTakeFirst();
    if (!run || run.status !== 'waiting_ai' || run.next_step_index !== input.stepIndex) {
      return { resume: false };
    }
    const finalizeInvalidWaitingRun = async (): Promise<FlowRecordAiStepResult> => {
      await ctx.trx
        .updateTable('ludy_kernel.automation_flow_step_run')
        .set({
          execution_mode: 'skipped',
          status: 'skipped',
          error_code: 'FLOW_STATE_CHANGED',
          finished_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('run_id', '=', run.id)
        .where('step_index', '=', input.stepIndex)
        .where('status', '=', 'running')
        .execute();
      await ctx.trx
        .updateTable('ludy_kernel.automation_flow_run')
        .set({
          status: 'skipped',
          reason_code: 'FLOW_STATE_CHANGED',
          lease_expires_at: null,
          updated_at: ctx.now,
          finished_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', run.id)
        .execute();
      ctx.audit({
        flow_id: run.flow_id,
        run_id: run.id,
        step_index: input.stepIndex,
        status: 'skipped',
        reason_code: 'FLOW_STATE_CHANGED',
      });
      return { resume: false };
    };

    const flow = await ctx.trx
      .selectFrom('ludy_kernel.automation_flow')
      .select(['id', 'steps', 'trigger_event'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', run.flow_id)
      .executeTakeFirst();
    if (!flow) return finalizeInvalidWaitingRun();
    const parsedSteps = zFlowSteps.safeParse(flow.steps);
    if (!parsedSteps.success) return finalizeInvalidWaitingRun();
    const step = parsedSteps.data[input.stepIndex];
    if (!step) return finalizeInvalidWaitingRun();

    const triggerSpec = FLOW_TRIGGER_SPECS[run.trigger_event_type as FlowTriggerEvent];
    const confidential = input.confidential ?? (triggerSpec?.confidential === true);
    const effectiveTainted = input.executionMode === 'ai_executed' ? true : input.taintedOutput;
    const stepIdempotencyKey = `flow:${run.id}:step:${input.stepIndex}`;

    const existingStep = await ctx.trx
      .selectFrom('ludy_kernel.automation_flow_step_run')
      .select(['id', 'status', 'started_at'])
      .where('org_id', '=', ctx.orgId)
      .where('run_id', '=', run.id)
      .where('step_index', '=', input.stepIndex)
      .executeTakeFirst();
    if (existingStep) {
      if (existingStep.status !== 'running') {
        return { resume: false };
      }
      // Fencing check (#13631): if a newer worker reclaimed the expired claim, ignore a stale worker's late commit.
      if (
        input.claimStartedAt !== undefined &&
        new Date(existingStep.started_at).toISOString() !== input.claimStartedAt
      ) {
        return { resume: false };
      }
      await ctx.trx
        .updateTable('ludy_kernel.automation_flow_step_run')
        .set({
          execution_mode: input.executionMode,
          status: input.status,
          tainted_output: effectiveTainted,
          ai_step_id: input.aiStepId ?? null,
          input_summary: serializeStepSummary({ actionType: step.actionType }, confidential),
          output_summary: serializeStepSummary(input.outputSummary, confidential),
          error_code: input.errorCode ?? null,
          finished_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', existingStep.id)
        .execute();
    } else {
      await ctx.trx
        .insertInto('ludy_kernel.automation_flow_step_run')
        .values({
          org_id: ctx.orgId,
          run_id: run.id,
          step_index: input.stepIndex,
          step_id: step.id,
          step_kind: step.kind,
          action_type: step.actionType,
          risk_tier: 'R0',
          execution_mode: input.executionMode,
          status: input.status,
          tainted_output: effectiveTainted,
          target_command: null,
          step_idempotency_key: stepIdempotencyKey,
          proposal_id: null,
          ai_step_id: input.aiStepId ?? null,
          input_summary: serializeStepSummary({ actionType: step.actionType }, confidential),
          output_summary: serializeStepSummary(input.outputSummary, confidential),
          error_code: input.errorCode ?? null,
          started_at: ctx.now,
          finished_at: ctx.now,
        })
        .execute();
    }

    const nextIndex = input.stepIndex + 1;
    if (input.stopRun) {
      const terminalStatus: FlowRunStatus = input.stepIndex > 0 ? 'partial' : 'skipped';
      await ctx.trx
        .updateTable('ludy_kernel.automation_flow_run')
        .set({
          status: terminalStatus,
          reason_code: input.errorCode ?? 'AI_OFF',
          next_step_index: nextIndex,
          lease_expires_at: null,
          ai_tokens_in: sql<number>`ai_tokens_in + ${input.tokensIn}`,
          ai_tokens_out: sql<number>`ai_tokens_out + ${input.tokensOut}`,
          updated_at: ctx.now,
          finished_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', run.id)
        .execute();
      ctx.audit({
        flow_id: run.flow_id,
        run_id: run.id,
        step_index: input.stepIndex,
        execution_mode: input.executionMode,
        ai_step_id: input.aiStepId ?? null,
        stopped: true,
      });
      return { resume: false };
    }

    await ctx.trx
      .updateTable('ludy_kernel.automation_flow_run')
      .set({
        status: 'queued',
        next_step_index: nextIndex,
        lease_expires_at: null,
        ai_tokens_in: sql<number>`ai_tokens_in + ${input.tokensIn}`,
        ai_tokens_out: sql<number>`ai_tokens_out + ${input.tokensOut}`,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', run.id)
      .execute();

    ctx.audit({
      flow_id: run.flow_id,
      run_id: run.id,
      step_index: input.stepIndex,
      execution_mode: input.executionMode,
      ai_step_id: input.aiStepId ?? null,
      tainted: effectiveTainted,
    });

    return {
      resume: true,
      flowId: run.flow_id,
      idempotencyKey: run.idempotency_key,
      triggerEventId: run.trigger_event_id,
      triggerEventType: run.trigger_event_type as FlowTriggerEvent,
    };
  },
});

export interface FlowScheduleCandidate {
  readonly triggerEventId: string;
  readonly triggerEventType: FlowScheduleTriggerEvent;
  readonly idempotencyKey: string;
  readonly rawPayload: Record<string, unknown>;
}

export interface FlowScheduleCandidatesResult {
  readonly candidates: FlowScheduleCandidate[];
  readonly orgActive?: number;
}

export interface FlowScheduleCandidatesEvalResult extends FlowScheduleCandidatesResult {
  readonly triggerEvent: FlowScheduleTriggerEvent | null;
  readonly moduleDisabled: boolean;
  readonly shouldStampSwept: boolean;
  readonly evaluatedAt: string;
}

export interface FlowMarkSweptResult {
  readonly updated: number;
}

const zFlowScheduleCandidatesInput = z.strictObject({
  flowId: zId,
  limit: z.number().int().min(1).max(25).default(25),
});

async function evaluateFlowScheduleCandidates(
  ctx: Pick<QueryContext, 'trx' | 'orgId' | 'actor' | 'query' | 'installed' | 'appEnabled'>,
  input: z.infer<typeof zFlowScheduleCandidatesInput>,
  now: Date,
): Promise<FlowScheduleCandidatesEvalResult> {
  if (ctx.actor.type !== 'system') {
    throw new DomainError('FORBIDDEN', 403, 'Only the system actor may evaluate flow schedule candidates');
  }
  const evaluatedAt = now.toISOString();
  const flow = await ctx.trx
    .selectFrom('ludy_kernel.automation_flow')
    .selectAll()
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', input.flowId)
    .executeTakeFirst();
  if (!flow || flow.status !== 'enabled' || flow.trigger_type !== 'schedule') {
    return {
      candidates: [],
      triggerEvent: null,
      moduleDisabled: false,
      shouldStampSwept: false,
      evaluatedAt,
    };
  }

  let offApps: readonly string[] | null = null;
  let moduleDisabled = false;
  for (const mod of flow.required_modules) {
    if (mod === 'kernel') continue;
    if (ctx.appEnabled) {
      if (!(await ctx.appEnabled(mod))) {
        moduleDisabled = true;
        break;
      }
    } else {
      if (offApps === null) offApps = await offAppsOf(ctx.trx, ctx.orgId);
      if (!ctx.installed(mod) || offApps.includes(mod)) {
        moduleDisabled = true;
        break;
      }
    }
  }
  const triggerEvent = flow.trigger_event as FlowScheduleTriggerEvent;
  if (moduleDisabled) {
    // Signal callers to advance last_swept_at when rotating so flows belonging to orgs with
    // disabled apps rotate to the back of the bounded cross-org sweep queue instead of starving active orgs.
    return {
      candidates: [],
      triggerEvent,
      moduleDisabled: true,
      shouldStampSwept: true,
      evaluatedAt,
    };
  }

  // Bound candidates to remaining free concurrent active-run slots for the org so runs parked
  // in waiting_ai never cause excess scheduled candidates to be written as terminal RATE_LIMITED
  // under the bucket idempotency key and silently dropped.
  const { rows: activeRows } = await sql<{ org_active: number }>`
    SELECT count(*)::int AS org_active
    FROM ludy_kernel.automation_flow_run
    WHERE org_id = ${ctx.orgId}::uuid
      AND status IN ('queued', 'running', 'waiting_ai')
      AND lease_expires_at > ${now}::timestamptz`.execute(ctx.trx);
  const orgActive = activeRows[0]?.org_active ?? 0;
  const availableSlots = Math.max(0, FLOW_LIMITS.MAX_CONCURRENT_ACTIVE_RUNS_PER_ORG - orgActive);
  const effectiveLimit = Math.min(input.limit, availableSlots);
  if (effectiveLimit === 0) {
    // Do NOT stamp last_swept_at when skipped for org capacity so this flow stays ahead next tick.
    return {
      candidates: [],
      orgActive,
      triggerEvent,
      moduleDisabled: false,
      shouldStampSwept: false,
      evaluatedAt,
    };
  }

  const cfg = asRecord(flow.trigger_config);
  const clock = vietnamClock(now);
  const candidates: FlowScheduleCandidate[] = [];

  const alreadyHasRun = async (idempotencyKey: string): Promise<boolean> => {
    const row = await ctx.trx
      .selectFrom('ludy_kernel.automation_flow_run')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('flow_id', '=', flow.id)
      .where('idempotency_key', '=', idempotencyKey)
      .executeTakeFirst();
    return Boolean(row);
  };

  switch (triggerEvent) {
      case 'finance.invoice.overdue': {
        if (!ctx.installed('finance')) break;
        const minOverdueDays =
          typeof cfg.minOverdueDays === 'number' && Number.isFinite(cfg.minOverdueDays) && cfg.minOverdueDays >= 1
            ? Math.min(Math.floor(cfg.minOverdueDays), 365)
            : 7;
        // Skip parties that already have a pending proposal from this flow, and exclude
        // already-dispatched (party, entity, oldestInvoice, bucket) keys BEFORE the candidate
        // LIMIT so top-balance reminded customers cannot starve freshly overdue customers ranked
        // below them, and a customer's next overdue invoice is not suppressed by an earlier run.
        // Compact UUIDs without hyphens so the full idempotency_key stays strictly <= 160 chars
        // (6 + 36 + 4 + 32 + 1 + 32 + 1 + 32 + 4 = 148 chars).
        const compactUuid = (id: string) => id.replace(/-/g, '').toLowerCase();
        const keyPrefix = `sched:${flow.id}:od:`;
        const { rows: pendingParties } = await sql<{ party_id: string; legal_entity_id: string | null }>`
          SELECT DISTINCT
            p.payload ->> 'partyId' AS party_id,
            p.payload ->> 'legalEntityId' AS legal_entity_id
          FROM ludy_kernel.proposal p
          WHERE p.org_id = ${ctx.orgId}::uuid
            AND p.source_flow_id = ${flow.id}::uuid
            AND p.status = 'pending'
            AND p.payload ? 'partyId'
          LIMIT 500`.execute(ctx.trx);
        const pendingPartySet = new Set<string>();
        const excludePartyEntityKeys: string[] = [];
        for (const row of pendingParties) {
          if (!row.party_id) continue;
          const pid = row.party_id.toLowerCase();
          pendingPartySet.add(pid);
          if (row.legal_entity_id) {
            excludePartyEntityKeys.push(`${pid}:${row.legal_entity_id.toLowerCase()}`);
          }
        }
        const { rows: existingRuns } = await sql<{ idempotency_key: string }>`
          SELECT r.idempotency_key
          FROM ludy_kernel.automation_flow_run r
          WHERE r.org_id = ${ctx.orgId}::uuid
            AND r.flow_id = ${flow.id}::uuid
            AND r.idempotency_key LIKE ${`${keyPrefix}%`}
          ORDER BY r.started_at DESC
          LIMIT 2000`.execute(ctx.trx);
        const excludeRunKeys: string[] = [];
        for (const runRow of existingRuns) {
          if (runRow.idempotency_key.startsWith(keyPrefix)) {
            excludeRunKeys.push(runRow.idempotency_key.slice(keyPrefix.length).toLowerCase());
          }
        }
        const overdueLookup = await ctx.query<
          Array<{
            readonly partyId: string;
            readonly legalEntityId: string;
            readonly invoiceId: string;
            readonly invoiceSource: 'purchase_document' | 'opening_invoice';
            readonly overdueDays: number;
            readonly amountDue: string;
            readonly customerTotalDue?: string;
            readonly currency: string;
          }>
        >('finance.flow.overdue_candidates_eval', {
          legalEntityId: flow.legal_entity_id,
          minOverdueDays,
          limit: Math.min(25, effectiveLimit * 5),
          excludePartyEntityKeys,
          excludeRunKeys,
        });
        if (overdueLookup.status !== 'ok') break;
        const overdue = overdueLookup.value;
        for (const row of overdue) {
          if (candidates.length >= effectiveLimit) break;
          if (pendingPartySet.has(row.partyId.toLowerCase())) continue;
          const overdueBucket =
            row.overdueDays >= 30 ? 'd30' : row.overdueDays >= 15 ? 'd15' : 'd7';
          const idempotencyKey = `${keyPrefix}${compactUuid(row.partyId)}:${compactUuid(row.legalEntityId)}:${compactUuid(row.invoiceId)}:${overdueBucket}`;
          if (await alreadyHasRun(idempotencyKey)) continue;
          candidates.push({
            triggerEventId: deterministicFlowUuid(`${ctx.orgId}:${idempotencyKey}`),
            triggerEventType: 'finance.invoice.overdue',
            idempotencyKey,
            rawPayload: {
              invoiceId: row.invoiceId,
              invoiceSource: row.invoiceSource,
              partyId: row.partyId,
              overdueDays: row.overdueDays,
              amountDue: row.amountDue,
              ...(row.customerTotalDue !== undefined ? { customerTotalDue: row.customerTotalDue } : {}),
              currency: row.currency,
              legalEntityId: row.legalEntityId,
            },
          });
        }
        break;
      }

      case 'finance.expense_budget.threshold_crossed': {
        if (!ctx.installed('finance')) break;
        const minThreshold: 'warning' | 'over' = cfg.minThreshold === 'over' ? 'over' : 'warning';
        const compactUuid = (id: string) => id.replace(/-/g, '').toLowerCase();
        const keyPrefix = `sched:${flow.id}:ba:`;
        const { rows: existingRuns } = await sql<{ idempotency_key: string }>`
          SELECT r.idempotency_key
          FROM ludy_kernel.automation_flow_run r
          WHERE r.org_id = ${ctx.orgId}::uuid
            AND r.flow_id = ${flow.id}::uuid
            AND r.idempotency_key LIKE ${`${keyPrefix}%`}
          ORDER BY r.started_at DESC
          LIMIT 500`.execute(ctx.trx);
        const excludeRunKeys: string[] = [];
        for (const runRow of existingRuns) {
          if (runRow.idempotency_key.startsWith(keyPrefix)) {
            excludeRunKeys.push(runRow.idempotency_key.slice(keyPrefix.length).toLowerCase());
          }
        }
        const alertsLookup = await ctx.query<
          Array<{
            readonly legalEntityId: string;
            readonly month: string;
            readonly regime: string;
            readonly currency: string;
            readonly category: string;
            readonly status: 'warning' | 'over';
            readonly threshold: number;
            readonly thresholdBucket: 't80' | 't100';
            readonly warningPct: number;
            readonly percentUsed: string | null;
            readonly budgetAmount: string;
            readonly actualAmount: string;
            readonly remainingAmount: string;
            readonly totalBudget: string;
            readonly totalActual: string;
          }>
        >('finance.flow.budget_alerts_eval', {
          legalEntityId: flow.legal_entity_id,
          minThreshold,
          limit: Math.min(25, effectiveLimit * 5),
          excludeRunKeys,
        });
        if (alertsLookup.status !== 'ok') break;
        const alerts = alertsLookup.value;
        for (const row of alerts) {
          if (candidates.length >= effectiveLimit) break;
          const idempotencyKey = `${keyPrefix}${compactUuid(row.legalEntityId)}:${row.month}:${row.category}:${row.thresholdBucket}`;
          if (await alreadyHasRun(idempotencyKey)) continue;
          candidates.push({
            triggerEventId: deterministicFlowUuid(`${ctx.orgId}:${idempotencyKey}`),
            triggerEventType: 'finance.expense_budget.threshold_crossed',
            idempotencyKey,
            rawPayload: {
              legalEntityId: row.legalEntityId,
              month: row.month,
              regime: row.regime,
              currency: row.currency,
              category: row.category,
              status: row.status,
              threshold: row.threshold,
              warningPct: row.warningPct,
              ...(row.percentUsed !== null ? { percentUsed: row.percentUsed } : {}),
              budgetAmount: row.budgetAmount,
              actualAmount: row.actualAmount,
              remainingAmount: row.remainingAmount,
              totalBudget: row.totalBudget,
              totalActual: row.totalActual,
            },
          });
        }
        break;
      }

      case 'finance.recurring_expense.due': {
        if (!ctx.installed('finance')) break;
        const leadDays =
          typeof cfg.leadDays === 'number' && Number.isFinite(cfg.leadDays) && cfg.leadDays >= 0
            ? Math.min(Math.floor(cfg.leadDays), 14)
            : 0;
        const compactUuid = (id: string) => id.replace(/-/g, '').toLowerCase();
        const keyPrefix = `sched:${flow.id}:rec:`;
        const { rows: existingRuns } = await sql<{ idempotency_key: string; status: string; started_at: Date | string }>`
          SELECT r.idempotency_key, r.status, r.started_at
          FROM ludy_kernel.automation_flow_run r
          WHERE r.org_id = ${ctx.orgId}::uuid
            AND r.flow_id = ${flow.id}::uuid
            AND r.idempotency_key LIKE ${`${keyPrefix}%`}
          ORDER BY r.started_at DESC
          LIMIT 500`.execute(ctx.trx);
        const excludeRunKeys: string[] = [];
        const attemptCountByBase = new Map<string, number>();
        const latestAttemptMsByBase = new Map<string, number>();
        const activeOrQueuedStatuses = new Set([
          'queued',
          'running',
          'waiting_ai',
          'waiting_approval',
          'succeeded',
          'partial',
        ]);
        const RETRY_BACKOFF_MS = 24 * 60 * 60 * 1000;
        const nowMs = now.getTime();
        for (const runRow of existingRuns) {
          if (!runRow.idempotency_key.startsWith(keyPrefix)) continue;
          const tail = runRow.idempotency_key.slice(keyPrefix.length).toLowerCase();
          const baseKey = tail.replace(/:r\d+$/, '');
          const nextCount = (attemptCountByBase.get(baseKey) ?? 0) + 1;
          attemptCountByBase.set(baseKey, nextCount);
          const startedMs = new Date(runRow.started_at).getTime();
          const prevLatest = latestAttemptMsByBase.get(baseKey) ?? 0;
          if (Number.isFinite(startedMs) && startedMs > prevLatest) {
            latestAttemptMsByBase.set(baseKey, startedMs);
          }
          // Exclude active/queued runs, base keys that exhausted retry cap (3 retries -> 4 total attempts),
          // or failed/blocked/skipped runs still within the 24-hour retry backoff window.
          const latestMs = latestAttemptMsByBase.get(baseKey) ?? 0;
          const inBackoff = Number.isFinite(latestMs) && latestMs > 0 && nowMs - latestMs < RETRY_BACKOFF_MS;
          if (activeOrQueuedStatuses.has(runRow.status) || nextCount >= 4 || inBackoff) {
            excludeRunKeys.push(baseKey);
          }
        }
        const enabledSinceDate = flow.enabled_at
          ? vietnamDateIso(flow.enabled_at instanceof Date ? flow.enabled_at : new Date(flow.enabled_at))
          : undefined;
        const dueLookup = await ctx.query<
          Array<{
            readonly templateId: string;
            readonly legalEntityId: string;
            readonly month: string;
            readonly voucherDate: string;
          }>
        >('finance.flow.recurring_candidates_eval', {
          legalEntityId: flow.legal_entity_id,
          ...(enabledSinceDate ? { enabledSinceDate } : {}),
          leadDays,
          limit: Math.min(25, effectiveLimit * 5),
          excludeRunKeys,
        });
        if (dueLookup.status !== 'ok') break;
        const dueItems = dueLookup.value;
        for (const row of dueItems) {
          if (candidates.length >= effectiveLimit) break;
          const baseKey = `${compactUuid(row.templateId)}:${row.month}`.toLowerCase();
          const priorAttempts = attemptCountByBase.get(baseKey) ?? 0;
          if (priorAttempts >= 4) continue;
          const idempotencyKey =
            priorAttempts === 0
              ? `${keyPrefix}${baseKey}`
              : `${keyPrefix}${baseKey}:r${priorAttempts}`;
          if (await alreadyHasRun(idempotencyKey)) continue;
          candidates.push({
            triggerEventId: deterministicFlowUuid(`${ctx.orgId}:${idempotencyKey}`),
            triggerEventType: 'finance.recurring_expense.due',
            idempotencyKey,
            rawPayload: {
              templateId: row.templateId,
              legalEntityId: row.legalEntityId,
              month: row.month,
              voucherDate: row.voucherDate,
            },
          });
        }
        break;
      }

      case 'finance.month_end.approaching': {
        const { rows: appRows } = await sql<{ enabled: boolean }>`
          SELECT ludy_kernel.org_app_on(${ctx.orgId}::uuid, 'finance') AS enabled`.execute(ctx.trx);
        if (appRows[0]?.enabled !== true) {
          break;
        }
        const actingUserId = flow.enabled_by ?? flow.created_by;
        if (!actingUserId) {
          break;
        }
        const actorCtx = await loadAutomationActorContext(ctx, actingUserId);
        if (
          !actorCtx ||
          !actorCtx.activeMember ||
          !actorCtx.accountActive ||
          (actorCtx.role !== 'owner' && actorCtx.role !== 'admin' && actorCtx.role !== 'member')
        ) {
          break;
        }
        const todayIso = vietnamDateIso(now);
        const windows = evaluateMonthEndWindow(todayIso, cfg);
        if (windows.length === 0) {
          break;
        }
        const compactUuid = (id: string) => id.replace(/-/g, '').toLowerCase();
        const keyPrefix = `sched:${flow.id}:me:`;
        const processEntity = async (entityId: string): Promise<void> => {
          for (const w of windows) {
            if (candidates.length >= effectiveLimit) break;
            const idempotencyKey = `${keyPrefix}${compactUuid(entityId)}:${w.period}:${w.window}`;
            if (await alreadyHasRun(idempotencyKey)) continue;
            const readiness = await loadFinanceMonthEndReadiness(
              ctx.trx,
              ctx.orgId,
              entityId,
              w.period,
              w.monthFrom,
              w.monthNext,
              w.monthEndDate,
              todayIso,
            );
            // Skip locked periods and empty entities (#13707 no_data: zero false-positive kickoff tasks).
            if (readiness.periodLocked || !readiness.hasData) continue;
            candidates.push({
              triggerEventId: deterministicFlowUuid(`${ctx.orgId}:${idempotencyKey}`),
              triggerEventType: 'finance.month_end.approaching',
              idempotencyKey,
              rawPayload: {
                legalEntityId: entityId,
                period: w.period,
                window: w.window,
                daysUntilEnd: w.daysUntilEnd,
                monthEndDate: w.monthEndDate,
              },
            });
          }
        };

        if (flow.legal_entity_id !== null) {
          if (!actorHasEntityAccess(actorCtx, flow.legal_entity_id)) {
            break;
          }
          await processEntity(flow.legal_entity_id);
        } else {
          const restrictToActorEntities =
            !actorCtx.wholeOrg && actorCtx.role !== 'owner' && actorCtx.role !== 'admin';
          if (restrictToActorEntities && actorCtx.legalEntityIds.length === 0) {
            break;
          }
          // Keyset-paginate legal entities on (is_default DESC, id ASC) so orgs with >50 entities
          // never silently skip entities past index 50 (matching payable-overdue-flow.ts).
          const entityPageSize = 50;
          const maxEntityScan = 1000;
          let cursor: { is_default: boolean; id: string } | null = null;
          let scanned = 0;
          while (candidates.length < effectiveLimit && scanned < maxEntityScan) {
            let entityQ = ctx.trx
              .selectFrom('ludy_kernel.legal_entity')
              .select(['id', 'is_default'])
              .where('org_id', '=', ctx.orgId);
            if (restrictToActorEntities) {
              entityQ = entityQ.where('id', 'in', [...actorCtx.legalEntityIds]);
            }
            if (cursor !== null) {
              const c = cursor;
              entityQ = entityQ.where((eb) =>
                c.is_default
                  ? eb.or([
                      eb.and([eb('is_default', '=', true), eb('id', '>', c.id)]),
                      eb('is_default', '=', false),
                    ])
                  : eb.and([eb('is_default', '=', false), eb('id', '>', c.id)]),
              );
            }
            const pageLimit = Math.min(entityPageSize, maxEntityScan - scanned);
            const rawPage = await entityQ
              .orderBy('is_default', 'desc')
              .orderBy('id', 'asc')
              .limit(pageLimit + 1)
              .execute();
            const hasMore = rawPage.length > pageLimit;
            const page = hasMore ? rawPage.slice(0, pageLimit) : rawPage;
            if (page.length === 0) break;
            scanned += page.length;
            for (const row of page) {
              if (candidates.length >= effectiveLimit) break;
              await processEntity(row.id);
            }
            if (!hasMore) break;
            const last = page[page.length - 1]!;
            cursor = { is_default: last.is_default, id: last.id };
          }
        }
        break;
      }

      case 'finance.tax_deadline.approaching': {
        if (!ctx.installed('finance')) break;
        const { rows: appRows } = await sql<{ enabled: boolean }>`
          SELECT ludy_kernel.org_app_on(${ctx.orgId}::uuid, 'finance') AS enabled`.execute(ctx.trx);
        if (appRows[0]?.enabled !== true) {
          break;
        }
        const actingUserId = flow.enabled_by ?? flow.created_by;
        if (!actingUserId) {
          break;
        }
        const actorCtx = await loadAutomationActorContext(ctx, actingUserId);
        if (
          !actorCtx ||
          !actorCtx.activeMember ||
          !actorCtx.accountActive ||
          (actorCtx.role !== 'owner' && actorCtx.role !== 'admin' && actorCtx.role !== 'member')
        ) {
          break;
        }
        let targetEntityIds: string[] | undefined;
        if (flow.legal_entity_id !== null) {
          if (!actorHasEntityAccess(actorCtx, flow.legal_entity_id)) {
            break;
          }
          targetEntityIds = [flow.legal_entity_id];
        } else if (!actorCtx.wholeOrg && actorCtx.role !== 'owner' && actorCtx.role !== 'admin') {
          if (actorCtx.legalEntityIds.length === 0) break;
          targetEntityIds = actorCtx.legalEntityIds.slice(0, 500);
        }
        const horizonDays =
          typeof cfg.horizonDays === 'number' && Number.isFinite(cfg.horizonDays)
            ? Math.max(1, Math.min(Math.floor(cfg.horizonDays), 14))
            : 14;
        const keyPrefix = `sched:${flow.id}:td:`;
        const { rows: existingRuns } = await sql<{ idempotency_key: string }>`
          SELECT r.idempotency_key
          FROM ludy_kernel.automation_flow_run r
          WHERE r.org_id = ${ctx.orgId}::uuid
            AND r.flow_id = ${flow.id}::uuid
            AND r.idempotency_key LIKE ${`${keyPrefix}%`}
            AND r.started_at >= pg_catalog.now() - interval '90 days'
          ORDER BY r.started_at DESC
          LIMIT 2000`.execute(ctx.trx);
        const excludeRunKeys: string[] = [];
        for (const runRow of existingRuns) {
          if (runRow.idempotency_key.startsWith(keyPrefix)) {
            excludeRunKeys.push(runRow.idempotency_key.slice(keyPrefix.length).toLowerCase());
          }
        }
        const deadlineLookup = await ctx.query<FlowTaxDeadlineCandidateShape[]>(
          'finance.flow.tax_deadline_candidates_eval',
          {
            ...(flow.legal_entity_id !== null
              ? { legalEntityId: flow.legal_entity_id }
              : targetEntityIds
                ? { legalEntityIds: targetEntityIds }
                : {}),
            asOfDate: vietnamDateIso(now),
            horizonDays,
            limit: Math.min(50, effectiveLimit * 5),
            includeNoData: false,
            includeReadiness: false,
            excludeRunKeys,
          },
        );
        if (deadlineLookup.status !== 'ok') break;
        const deadlineItems = deadlineLookup.value;
        for (const row of deadlineItems) {
          if (candidates.length >= effectiveLimit) break;
          if (!row.hasData || !row.runKey || !row.obligation || !row.period || !row.dueDate || !row.bucket) {
            continue;
          }
          const idempotencyKey = `${keyPrefix}${row.runKey}`;
          if (await alreadyHasRun(idempotencyKey)) continue;
          candidates.push({
            triggerEventId: deterministicFlowUuid(`${ctx.orgId}:${idempotencyKey}`),
            triggerEventType: 'finance.tax_deadline.approaching',
            idempotencyKey,
            rawPayload: {
              legalEntityId: row.legalEntityId,
              obligation: row.obligation,
              period: row.period,
              dueDate: row.dueDate,
              bucket: row.bucket,
            },
          });
        }
        break;
      }

      case 'finance.payable.overdue': {
        if (!ctx.installed('finance')) break;
        const { rows: appRows } = await sql<{ enabled: boolean }>`
          SELECT ludy_kernel.org_app_on(${ctx.orgId}::uuid, 'finance') AS enabled`.execute(ctx.trx);
        if (appRows[0]?.enabled !== true) {
          break;
        }
        const actingUserId = flow.enabled_by ?? flow.created_by;
        if (!actingUserId) {
          break;
        }
        const actorCtx = await loadAutomationActorContext(ctx, actingUserId);
        if (
          !actorCtx ||
          !actorCtx.activeMember ||
          !actorCtx.accountActive ||
          (actorCtx.role !== 'owner' && actorCtx.role !== 'admin' && actorCtx.role !== 'member')
        ) {
          break;
        }
        let targetEntityIds: string[] | undefined;
        if (flow.legal_entity_id !== null) {
          if (!actorHasEntityAccess(actorCtx, flow.legal_entity_id)) {
            break;
          }
          targetEntityIds = [flow.legal_entity_id];
        } else if (!actorCtx.wholeOrg && actorCtx.role !== 'owner' && actorCtx.role !== 'admin') {
          if (actorCtx.legalEntityIds.length === 0) break;
          targetEntityIds = actorCtx.legalEntityIds.slice(0, 500);
        }
        const minOverdueDays =
          typeof cfg.minOverdueDays === 'number' && Number.isFinite(cfg.minOverdueDays) && cfg.minOverdueDays >= 1
            ? Math.min(Math.floor(cfg.minOverdueDays), 365)
            : 1;
        const keyPrefix = `sched:${flow.id}:po:`;
        const { rows: existingRuns } = await sql<{ idempotency_key: string }>`
          SELECT r.idempotency_key
          FROM ludy_kernel.automation_flow_run r
          WHERE r.org_id = ${ctx.orgId}::uuid
            AND r.flow_id = ${flow.id}::uuid
            AND r.idempotency_key LIKE ${`${keyPrefix}%`}
            AND r.started_at >= pg_catalog.now() - interval '90 days'
          ORDER BY r.started_at DESC
          LIMIT 2000`.execute(ctx.trx);
        const excludeRunKeys: string[] = [];
        for (const runRow of existingRuns) {
          if (runRow.idempotency_key.startsWith(keyPrefix)) {
            excludeRunKeys.push(runRow.idempotency_key.slice(keyPrefix.length).toLowerCase());
          }
        }
        const overdueBucketsLookup = await ctx.query<FlowOverduePayableCandidateShape[]>(
          'finance.flow.overdue_payable_candidates_eval',
          {
            ...(flow.legal_entity_id !== null
              ? { legalEntityId: flow.legal_entity_id }
              : targetEntityIds
                ? { legalEntityIds: targetEntityIds }
                : {}),
            asOfDate: vietnamDateIso(now),
            minOverdueDays,
            limit: Math.min(50, effectiveLimit * 5),
            includeNoData: false,
            excludeRunKeys,
          },
        );
        if (overdueBucketsLookup.status !== 'ok') break;
        const overdueBuckets = overdueBucketsLookup.value;
        for (const row of overdueBuckets) {
          if (candidates.length >= effectiveLimit) break;
          if (!row.hasData || !row.runKey || !row.bucket) {
            continue;
          }
          const idempotencyKey = `${keyPrefix}${row.runKey}`;
          if (await alreadyHasRun(idempotencyKey)) continue;
          candidates.push({
            triggerEventId: deterministicFlowUuid(`${ctx.orgId}:${idempotencyKey}`),
            triggerEventType: 'finance.payable.overdue',
            idempotencyKey,
            rawPayload: {
              legalEntityId: row.legalEntityId,
              bucket: row.bucket,
            },
          });
        }
        break;
      }

      case 'finance.advance.overdue': {
        if (!ctx.installed('finance')) break;
        const { rows: appRows } = await sql<{ enabled: boolean }>`
          SELECT ludy_kernel.org_app_on(${ctx.orgId}::uuid, 'finance') AS enabled`.execute(ctx.trx);
        if (appRows[0]?.enabled !== true) {
          break;
        }
        const actingUserId = flow.enabled_by ?? flow.created_by;
        if (!actingUserId) {
          break;
        }
        const actorCtx = await loadAutomationActorContext(ctx, actingUserId);
        if (
          !actorCtx ||
          !actorCtx.activeMember ||
          !actorCtx.accountActive ||
          (actorCtx.role !== 'owner' && actorCtx.role !== 'admin' && actorCtx.role !== 'member')
        ) {
          break;
        }
        let targetEntityIds: string[] | undefined;
        if (flow.legal_entity_id !== null) {
          if (!actorHasEntityAccess(actorCtx, flow.legal_entity_id)) {
            break;
          }
          targetEntityIds = [flow.legal_entity_id];
        } else if (!actorCtx.wholeOrg && actorCtx.role !== 'owner' && actorCtx.role !== 'admin') {
          if (actorCtx.legalEntityIds.length === 0) break;
          targetEntityIds = actorCtx.legalEntityIds.slice(0, 500);
        }
        const minOverdueDays =
          typeof cfg.minOverdueDays === 'number' && Number.isFinite(cfg.minOverdueDays) && cfg.minOverdueDays >= 31
            ? Math.min(Math.floor(cfg.minOverdueDays), 365)
            : 31;
        const keyPrefix = `sched:${flow.id}:ao:`;
        const { rows: existingRuns } = await sql<{ idempotency_key: string }>`
          SELECT r.idempotency_key
          FROM ludy_kernel.automation_flow_run r
          WHERE r.org_id = ${ctx.orgId}::uuid
            AND r.flow_id = ${flow.id}::uuid
            AND r.idempotency_key LIKE ${`${keyPrefix}%`}
            AND r.started_at >= pg_catalog.now() - interval '90 days'
          ORDER BY r.started_at DESC
          LIMIT 2000`.execute(ctx.trx);
        const excludeRunKeys: string[] = [];
        for (const runRow of existingRuns) {
          if (runRow.idempotency_key.startsWith(keyPrefix)) {
            excludeRunKeys.push(runRow.idempotency_key.slice(keyPrefix.length).toLowerCase());
          }
        }
        const lookup = await ctx.query<FlowOverdueAdvanceCandidateShape[]>(
          'finance.flow.overdue_advance_candidates_eval',
          {
            ...(flow.legal_entity_id !== null
              ? { legalEntityId: flow.legal_entity_id }
              : targetEntityIds
                ? { legalEntityIds: targetEntityIds }
                : {}),
            asOfDate: vietnamDateIso(now),
            minOverdueDays,
            limit: Math.min(50, effectiveLimit * 5),
            excludeRunKeys,
          },
        );
        if (lookup.status !== 'ok') break;
        const overdueBuckets = lookup.value;
        for (const row of overdueBuckets) {
          if (candidates.length >= effectiveLimit) break;
          if (!row.hasData || !row.runKey) {
            continue;
          }
          const idempotencyKey = `${keyPrefix}${row.runKey}`;
          if (await alreadyHasRun(idempotencyKey)) continue;
          candidates.push({
            triggerEventId: deterministicFlowUuid(`${ctx.orgId}:${idempotencyKey}`),
            triggerEventType: 'finance.advance.overdue',
            idempotencyKey,
            rawPayload: {
              legalEntityId: row.legalEntityId,
              bucket: row.bucket,
            },
          });
        }
        break;
      }

      case 'finance.bank.balance_mismatch': {
        if (!ctx.installed('finance')) break;
        const { rows: appRows } = await sql<{ enabled: boolean }>`
          SELECT ludy_kernel.org_app_on(${ctx.orgId}::uuid, 'finance') AS enabled`.execute(ctx.trx);
        if (appRows[0]?.enabled !== true) {
          break;
        }
        const actingUserId = flow.enabled_by ?? flow.created_by;
        if (!actingUserId) {
          break;
        }
        const actorCtx = await loadAutomationActorContext(ctx, actingUserId);
        if (
          !actorCtx ||
          !actorCtx.activeMember ||
          !actorCtx.accountActive ||
          (actorCtx.role !== 'owner' && actorCtx.role !== 'admin' && actorCtx.role !== 'member')
        ) {
          break;
        }
        let targetEntityIds: string[] | undefined;
        if (flow.legal_entity_id !== null) {
          if (!actorHasEntityAccess(actorCtx, flow.legal_entity_id)) {
            break;
          }
          targetEntityIds = [flow.legal_entity_id];
        } else if (!actorCtx.wholeOrg && actorCtx.role !== 'owner' && actorCtx.role !== 'admin') {
          if (actorCtx.legalEntityIds.length === 0) break;
          targetEntityIds = actorCtx.legalEntityIds.slice(0, 500);
        }
        const keyPrefix = `sched:${flow.id}:bm:`;
        const { rows: existingRuns } = await sql<{ idempotency_key: string }>`
          SELECT r.idempotency_key
          FROM ludy_kernel.automation_flow_run r
          WHERE r.org_id = ${ctx.orgId}::uuid
            AND r.flow_id = ${flow.id}::uuid
            AND r.idempotency_key LIKE ${`${keyPrefix}%`}
            AND r.started_at >= pg_catalog.now() - interval '90 days'
          ORDER BY r.started_at DESC
          LIMIT 2000`.execute(ctx.trx);
        const excludeRunKeys: string[] = [];
        for (const runRow of existingRuns) {
          if (runRow.idempotency_key.startsWith(keyPrefix)) {
            excludeRunKeys.push(runRow.idempotency_key.slice(keyPrefix.length).toLowerCase());
          }
        }
        const parsedConditions = zFlowConditions.safeParse(flow.conditions);
        const flowConditions: FlowConditions = parsedConditions.success
          ? parsedConditions.data
          : { combinator: 'and', rules: [] };
        const pageSize = flowConditions.rules.length > 0 ? 50 : Math.min(50, effectiveLimit * 5);
        const maxPages = 20;
        let afterLegalEntityId: string | null = null;
        let afterDriftBucket: BankBalanceDriftBucketKey | null = null;
        let afterAbsDifference: string | null = null;
        let afterAccountCode: string | null = null;
        const asOfDate = vietnamDateIso(now);

        for (let page = 0; page < maxPages && candidates.length < effectiveLimit; page += 1) {
          const curEntityId: string | null = afterLegalEntityId;
          const curBucket: BankBalanceDriftBucketKey | null = afterDriftBucket;
          const curAbsDiff: string | null = afterAbsDifference;
          const curAccountCode: string | null = afterAccountCode;
          const lookup: Lookup<FlowBankBalanceMismatchCandidateShape[]> =
            await ctx.query<FlowBankBalanceMismatchCandidateShape[]>(
              'finance.flow.bank_balance_mismatch_candidates_eval',
              {
                ...(flow.legal_entity_id !== null
                  ? { legalEntityId: flow.legal_entity_id }
                  : targetEntityIds
                    ? { legalEntityIds: targetEntityIds }
                    : {}),
                asOfDate,
                limit: pageSize,
                excludeRunKeys,
                ...(curEntityId && curBucket && curAbsDiff !== null && curAccountCode
                  ? {
                      afterLegalEntityId: curEntityId,
                      afterDriftBucket: curBucket,
                      afterAbsDifference: curAbsDiff,
                      afterAccountCode: curAccountCode,
                    }
                  : {}),
              },
            );
          if (lookup.status !== 'ok') break;
          const mismatches: FlowBankBalanceMismatchCandidateShape[] = lookup.value;
          if (mismatches.length === 0) break;

          for (const row of mismatches) {
            if (candidates.length >= effectiveLimit) break;
            if (!row.hasData || !row.runKey) {
              continue;
            }
            // Evaluate flow conditions BEFORE emitting candidates so CONDITIONS_NOT_MET runs
            // never occupy the bucket idempotency key when drift grows within the same bucket (#14178).
            const triggerMap = new Map<string, unknown>([
              ['bankMismatch.legalEntityId', row.legalEntityId],
              ['bankMismatch.asOfDate', row.asOfDate],
              ['bankMismatch.accountCode', row.accountCode],
              ['bankMismatch.statementDate', row.statementDate],
              ['bankMismatch.driftBucket', row.driftBucket],
              [
                'bankMismatch.driftBucketLabel',
                formatBankBalanceDriftBucketLabel(row.driftBucket, 'vi', row.currency),
              ],
              ['bankMismatch.currency', row.currency],
              ['bankMismatch.statementBalance', row.statementBalance],
              ['bankMismatch.ledgerBalance', row.ledgerBalance],
              ['bankMismatch.difference', row.difference],
              ['bankMismatch.absDifference', row.absDifference],
              ['bankMismatch.likelyCause', row.likelyCause],
              ['bankMismatch.likelyCauseLabel', formatBankBalanceLikelyCauseLabel(row.likelyCause, 'vi')],
              ['bankMismatch.manualVoucherCount', row.manualVoucherCount],
              ['bankMismatch.duplicateLineCount', row.duplicateLineCount],
              ['bankMismatch.balanceBreakCount', row.balanceBreakCount],
              ['bankMismatch.hasData', row.hasData],
            ]);
            if (
              !evaluateFlowConditions(
                flowConditions,
                triggerMap,
                FLOW_TRIGGER_SPECS['finance.bank.balance_mismatch'].fields,
              )
            ) {
              continue;
            }
            const idempotencyKey = `${keyPrefix}${row.runKey}`;
            if (await alreadyHasRun(idempotencyKey)) continue;
            candidates.push({
              triggerEventId: deterministicFlowUuid(`${ctx.orgId}:${idempotencyKey}`),
              triggerEventType: 'finance.bank.balance_mismatch',
              idempotencyKey,
              rawPayload: {
                legalEntityId: row.legalEntityId,
                accountCode: row.accountCode,
                statementDate: row.statementDate,
                driftBucket: row.driftBucket,
              },
            });
          }

          if (mismatches.length < pageSize) break;
          const last: FlowBankBalanceMismatchCandidateShape = mismatches[mismatches.length - 1]!;
          afterLegalEntityId = last.legalEntityId;
          afterDriftBucket = last.driftBucket;
          afterAbsDifference = last.absDifference;
          afterAccountCode = last.accountCode;
        }
        break;
      }

      case 'finance.stock.low': {
        if (!ctx.installed('finance')) break;
        const { rows: appRows } = await sql<{ enabled: boolean }>`
          SELECT ludy_kernel.org_app_on(${ctx.orgId}::uuid, 'finance') AS enabled`.execute(ctx.trx);
        if (appRows[0]?.enabled !== true) {
          break;
        }
        const actingUserId = flow.enabled_by ?? flow.created_by;
        if (!actingUserId) {
          break;
        }
        const actorCtx = await loadAutomationActorContext(ctx, actingUserId);
        if (
          !actorCtx ||
          !actorCtx.activeMember ||
          !actorCtx.accountActive ||
          (actorCtx.role !== 'owner' && actorCtx.role !== 'admin' && actorCtx.role !== 'member')
        ) {
          break;
        }
        let targetEntityIds: string[] | undefined;
        if (flow.legal_entity_id !== null) {
          if (!actorHasEntityAccess(actorCtx, flow.legal_entity_id)) {
            break;
          }
          targetEntityIds = [flow.legal_entity_id];
        } else if (!actorCtx.wholeOrg && actorCtx.role !== 'owner' && actorCtx.role !== 'admin') {
          if (actorCtx.legalEntityIds.length === 0) break;
          targetEntityIds = actorCtx.legalEntityIds.slice(0, 500);
        }
        const leadDays =
          typeof cfg.leadDays === 'number' &&
          Number.isInteger(cfg.leadDays) &&
          cfg.leadDays >= 1
            ? Math.min(cfg.leadDays, STOCK_LEAD_DAYS_MAX)
            : undefined;
        const keyPrefix = `sched:${flow.id}:sl:`;
        // Filter historical runs to the active Vietnam YYYY-MM period (matching databaseToday in
        // modules/finance/src/stock-low-flow.ts) so prior-month runs never fill the 2,000-row
        // excludeRunKeys cap, and paginate via offset decoupled from excludeRunKeys (#14329).
        const { rows: existingRuns } = await sql<{ idempotency_key: string }>`
          SELECT r.idempotency_key
          FROM ludy_kernel.automation_flow_run r
          WHERE r.org_id = ${ctx.orgId}::uuid
            AND r.flow_id = ${flow.id}::uuid
            AND r.idempotency_key LIKE ${`${keyPrefix}%`}
            AND r.idempotency_key LIKE ('%:' || pg_catalog.to_char(pg_catalog.now() AT TIME ZONE ${VIETNAM_TIME_ZONE}::text, 'YYYY-MM'))
            AND r.started_at >= pg_catalog.now() - interval '35 days'
          ORDER BY r.started_at DESC
          LIMIT 2000`.execute(ctx.trx);
        const excludeRunKeys: string[] = [];
        for (const runRow of existingRuns) {
          if (runRow.idempotency_key.startsWith(keyPrefix)) {
            excludeRunKeys.push(runRow.idempotency_key.slice(keyPrefix.length).toLowerCase());
          }
        }
        const parsedConditions = zFlowConditions.safeParse(flow.conditions);
        const flowConditions: FlowConditions = parsedConditions.success
          ? parsedConditions.data
          : { combinator: 'and', rules: [] };
        const pageSize = flowConditions.rules.length > 0 ? 50 : Math.min(50, Math.max(effectiveLimit * 5, 25));
        const MAX_SCAN_PAGES = 20;
        let offset = 0;
        for (let page = 0; page < MAX_SCAN_PAGES && candidates.length < effectiveLimit; page += 1) {
          const lookup = await ctx.query<FlowStockLowCandidateShape[]>(
            'finance.flow.low_stock_candidates_eval',
            {
              ...(flow.legal_entity_id !== null
                ? { legalEntityId: flow.legal_entity_id }
                : targetEntityIds
                  ? { legalEntityIds: targetEntityIds }
                  : {}),
              ...(leadDays !== undefined ? { leadDays } : {}),
              limit: pageSize,
              ...(offset > 0 ? { offset } : {}),
              excludeRunKeys,
            },
          );
          if (lookup.status !== 'ok') break;
          const rows = lookup.value;
          if (rows.length === 0) break;
          for (const row of rows) {
            if (candidates.length >= effectiveLimit) break;
            if (!row.hasData || !row.runKey) {
              continue;
            }
            // Evaluate flow conditions BEFORE emitting candidates so CONDITIONS_NOT_MET runs
            // never consume the monthly run key when stock drops further within the same bucket.
            const triggerMap = new Map<string, unknown>([
              ['stockLow.legalEntityId', row.legalEntityId],
              ['stockLow.asOfDate', row.asOfDate],
              ['stockLow.itemId', row.itemId],
              ['stockLow.itemCode', row.itemCode],
              ['stockLow.itemName', row.itemName],
              ['stockLow.unit', row.unit],
              ['stockLow.bucket', row.bucket],
              ['stockLow.bucketLabel', formatStockLowBucketLabel(row.bucket, 'vi')],
              ['stockLow.leadDays', row.leadDays],
              ['stockLow.onHand', row.onHand],
              ['stockLow.dailyOut', row.dailyOut],
              ['stockLow.coverDays', row.coverDays],
              ['stockLow.suggestedQuantity', row.suggestedQuantity],
              ['stockLow.hasData', row.hasData],
            ]);
            if (
              !evaluateFlowConditions(
                flowConditions,
                triggerMap,
                FLOW_TRIGGER_SPECS['finance.stock.low'].fields,
              )
            ) {
              continue;
            }
            const idempotencyKey = `${keyPrefix}${row.runKey}`;
            if (await alreadyHasRun(idempotencyKey)) {
              continue;
            }
            candidates.push({
              triggerEventId: deterministicFlowUuid(`${ctx.orgId}:${idempotencyKey}`),
              triggerEventType: 'finance.stock.low',
              idempotencyKey,
              rawPayload: {
                legalEntityId: row.legalEntityId,
                itemId: row.itemId,
                asOfDate: row.asOfDate,
                bucket: row.bucket,
              },
            });
          }
          offset += rows.length;
          if (rows.length < pageSize) break;
        }
        break;
      }

      case 'finance.fx.revaluation_due': {
        if (!ctx.installed('finance')) break;
        const { rows: appRows } = await sql<{ enabled: boolean }>`
          SELECT ludy_kernel.org_app_on(${ctx.orgId}::uuid, 'finance') AS enabled`.execute(ctx.trx);
        if (appRows[0]?.enabled !== true) {
          break;
        }
        const actingUserId = flow.enabled_by ?? flow.created_by;
        if (!actingUserId) {
          break;
        }
        const actorCtx = await loadAutomationActorContext(ctx, actingUserId);
        if (
          !actorCtx ||
          !actorCtx.activeMember ||
          !actorCtx.accountActive ||
          (actorCtx.role !== 'owner' && actorCtx.role !== 'admin' && actorCtx.role !== 'member')
        ) {
          break;
        }
        let targetEntityIds: string[] | undefined;
        if (flow.legal_entity_id !== null) {
          if (!actorHasEntityAccess(actorCtx, flow.legal_entity_id)) {
            break;
          }
          targetEntityIds = [flow.legal_entity_id];
        } else if (!actorCtx.wholeOrg && actorCtx.role !== 'owner' && actorCtx.role !== 'admin') {
          if (actorCtx.legalEntityIds.length === 0) break;
          targetEntityIds = actorCtx.legalEntityIds.slice(0, 500);
        }
        const todayIso = vietnamDateIso(now);
        const windows = evaluateMonthEndWindow(todayIso, {
          leadDays: cfg.leadDays,
          graceDaysAfter: cfg.graceDaysAfter,
        });
        if (windows.length === 0) {
          break;
        }
        const keyPrefix = `sched:${flow.id}:fx:`;
        const { rows: existingRuns } = await sql<{ idempotency_key: string }>`
          SELECT r.idempotency_key
          FROM ludy_kernel.automation_flow_run r
          WHERE r.org_id = ${ctx.orgId}::uuid
            AND r.flow_id = ${flow.id}::uuid
            AND r.idempotency_key LIKE ${`${keyPrefix}%`}
            AND r.started_at >= pg_catalog.now() - interval '90 days'
          ORDER BY r.started_at DESC
          LIMIT 2000`.execute(ctx.trx);
        const excludeRunKeys: string[] = [];
        for (const runRow of existingRuns) {
          if (runRow.idempotency_key.startsWith(keyPrefix)) {
            excludeRunKeys.push(runRow.idempotency_key.slice(keyPrefix.length).toLowerCase());
          }
        }
        const parsedConditions = zFlowConditions.safeParse(flow.conditions);
        const flowConditions: FlowConditions = parsedConditions.success
          ? parsedConditions.data
          : { combinator: 'and', rules: [] };
        const pageSize = flowConditions.rules.length > 0 ? 50 : Math.min(50, effectiveLimit * 5);
        const maxPages = 20;
        let lookupFailed = false;
        for (const win of windows) {
          if (candidates.length >= effectiveLimit || lookupFailed) break;
          const balanceAsOf = win.monthEndDate < todayIso ? win.monthEndDate : todayIso;
          let afterLegalEntityId: string | null = null;
          let afterCurrency: string | null = null;
          for (let page = 0; page < maxPages && candidates.length < effectiveLimit; page += 1) {
            const curEntityId: string | null = afterLegalEntityId;
            const curCurrency: string | null = afterCurrency;
            const lookup: Lookup<FlowFxRevaluationCandidateShape[]> =
              await ctx.query<FlowFxRevaluationCandidateShape[]>(
                'finance.flow.fx_revaluation_candidates_eval',
                {
                  ...(flow.legal_entity_id !== null
                    ? { legalEntityId: flow.legal_entity_id }
                    : targetEntityIds
                      ? { legalEntityIds: targetEntityIds }
                      : {}),
                  period: win.period,
                  asOfDate: balanceAsOf,
                  limit: pageSize,
                  excludeRunKeys,
                  ...(curEntityId && curCurrency
                    ? {
                        afterLegalEntityId: curEntityId,
                        afterCurrency: curCurrency,
                      }
                    : {}),
                },
              );
            if (lookup.status !== 'ok') {
              lookupFailed = true;
              break;
            }
            const fxRows: FlowFxRevaluationCandidateShape[] = lookup.value;
            if (fxRows.length === 0) break;

            for (const row of fxRows) {
              if (candidates.length >= effectiveLimit) break;
              if (!row.hasData || !row.runKey) {
                continue;
              }
              // Evaluate flow conditions BEFORE emitting candidates so CONDITIONS_NOT_MET runs
              // never consume the monthly (legalEntityId, currency, period) dedup key (#14219).
              const triggerMap = new Map<string, unknown>([
                ['fxReval.legalEntityId', row.legalEntityId],
                ['fxReval.asOfDate', row.asOfDate],
                ['fxReval.reportingDate', row.reportingDate],
                ['fxReval.period', row.period],
                ['fxReval.regime', row.regime],
                ['fxReval.destination', row.destination],
                ['fxReval.destinationLabel', formatFxRevaluationDestinationLabel(row.destination, 'vi')],
                ['fxReval.currency', row.currency],
                ['fxReval.bookCurrency', row.bookCurrency],
                ['fxReval.itemCount', row.itemCount],
                ['fxReval.arCount', row.arCount],
                ['fxReval.apCount', row.apCount],
                ['fxReval.arForeignTotal', row.arForeignTotal],
                ['fxReval.apForeignTotal', row.apForeignTotal],
                ['fxReval.arBookTotal', row.arBookTotal],
                ['fxReval.apBookTotal', row.apBookTotal],
                ['fxReval.exposureBookTotal', row.exposureBookTotal],
                ['fxReval.hasPendingProposal', row.hasPendingProposal],
                ['fxReval.truncated', row.truncated],
                ['fxReval.hasData', row.hasData],
              ]);
              if (
                !evaluateFlowConditions(
                  flowConditions,
                  triggerMap,
                  FLOW_TRIGGER_SPECS['finance.fx.revaluation_due'].fields,
                )
              ) {
                continue;
              }
              const idempotencyKey = `${keyPrefix}${row.runKey}`;
              if (await alreadyHasRun(idempotencyKey)) continue;
              candidates.push({
                triggerEventId: deterministicFlowUuid(`${ctx.orgId}:${idempotencyKey}`),
                triggerEventType: 'finance.fx.revaluation_due',
                idempotencyKey,
                rawPayload: {
                  legalEntityId: row.legalEntityId,
                  currency: row.currency,
                  period: row.period,
                },
              });
            }

            if (fxRows.length < pageSize) break;
            const last: FlowFxRevaluationCandidateShape = fxRows[fxRows.length - 1]!;
            afterLegalEntityId = last.legalEntityId;
            afterCurrency = last.currency;
          }
        }
        break;
      }

      case 'finance.depreciation.due': {
        if (!ctx.installed('finance')) break;
        const { rows: appRows } = await sql<{ enabled: boolean }>`
          SELECT ludy_kernel.org_app_on(${ctx.orgId}::uuid, 'finance') AS enabled`.execute(ctx.trx);
        if (appRows[0]?.enabled !== true) {
          break;
        }
        const actingUserId = flow.enabled_by ?? flow.created_by;
        if (!actingUserId) {
          break;
        }
        const actorCtx = await loadAutomationActorContext(ctx, actingUserId);
        if (
          !actorCtx ||
          !actorCtx.activeMember ||
          !actorCtx.accountActive ||
          (actorCtx.role !== 'owner' && actorCtx.role !== 'admin' && actorCtx.role !== 'member')
        ) {
          break;
        }
        let targetEntityIds: string[] | undefined;
        if (flow.legal_entity_id !== null) {
          if (!actorHasEntityAccess(actorCtx, flow.legal_entity_id)) {
            break;
          }
          targetEntityIds = [flow.legal_entity_id];
        } else if (!actorCtx.wholeOrg && actorCtx.role !== 'owner' && actorCtx.role !== 'admin') {
          if (actorCtx.legalEntityIds.length === 0) break;
          targetEntityIds = actorCtx.legalEntityIds.slice(0, 500);
        }
        const todayIso = vietnamDateIso(now);
        const windows = evaluateMonthEndWindow(todayIso, {
          leadDays: cfg.leadDays,
          graceDaysAfter: cfg.graceDaysAfter,
        });
        if (windows.length === 0) {
          break;
        }
        const keyPrefix = `sched:${flow.id}:depr:`;
        const { rows: existingRuns } = await sql<{ idempotency_key: string }>`
          SELECT r.idempotency_key
          FROM ludy_kernel.automation_flow_run r
          WHERE r.org_id = ${ctx.orgId}::uuid
            AND r.flow_id = ${flow.id}::uuid
            AND r.idempotency_key LIKE ${`${keyPrefix}%`}
            AND r.started_at >= pg_catalog.now() - interval '90 days'
          ORDER BY r.started_at DESC
          LIMIT 2000`.execute(ctx.trx);
        const excludeRunKeys: string[] = [];
        for (const runRow of existingRuns) {
          if (runRow.idempotency_key.startsWith(keyPrefix)) {
            excludeRunKeys.push(runRow.idempotency_key.slice(keyPrefix.length).toLowerCase());
          }
        }
        const parsedConditions = zFlowConditions.safeParse(flow.conditions);
        const flowConditions: FlowConditions = parsedConditions.success
          ? parsedConditions.data
          : { combinator: 'and', rules: [] };
        const pageSize = flowConditions.rules.length > 0 ? 50 : Math.min(50, effectiveLimit * 5);
        const maxPages = 20;
        let lookupFailed = false;
        for (const win of windows) {
          if (candidates.length >= effectiveLimit || lookupFailed) break;
          let afterLegalEntityId: string | null = null;
          for (let page = 0; page < maxPages && candidates.length < effectiveLimit; page += 1) {
            const curEntityId: string | null = afterLegalEntityId;
            const lookup: Lookup<FlowDepreciationDueCandidateShape[]> =
              await ctx.query<FlowDepreciationDueCandidateShape[]>(
                'finance.flow.depreciation_due_candidates_eval',
                {
                  ...(flow.legal_entity_id !== null
                    ? { legalEntityId: flow.legal_entity_id }
                    : targetEntityIds
                      ? { legalEntityIds: targetEntityIds }
                      : {}),
                  month: win.period,
                  limit: pageSize,
                  excludeRunKeys,
                  ...(curEntityId ? { afterLegalEntityId: curEntityId } : {}),
                },
              );
            if (lookup.status !== 'ok') {
              lookupFailed = true;
              break;
            }
            const deprRows: FlowDepreciationDueCandidateShape[] = lookup.value;
            if (deprRows.length === 0) break;

            for (const row of deprRows) {
              if (candidates.length >= effectiveLimit) break;
              if (!row.hasData || !row.runKey) {
                continue;
              }
              // Evaluate flow conditions BEFORE emitting candidates so CONDITIONS_NOT_MET runs
              // never consume the monthly (legalEntityId, month) dedup key (#14219).
              const triggerMap = new Map<string, unknown>([
                ['depreciation.legalEntityId', row.legalEntityId],
                ['depreciation.month', row.month],
                ['depreciation.reportingDate', row.reportingDate],
                ['depreciation.regime', row.regime],
                ['depreciation.currency', row.currency],
                ['depreciation.periodLocked', row.periodLocked],
                ['depreciation.canPrepareProposal', row.canPrepareProposal],
                ['depreciation.dueCount', row.dueCount],
                ['depreciation.postedCount', row.postedCount],
                ['depreciation.fullyAmortizedCount', row.fullyAmortizedCount],
                ['depreciation.heldBackCount', row.heldBackCount],
                ['depreciation.fixedAssetDueCount', row.fixedAssetDueCount],
                ['depreciation.prepaidDueCount', row.prepaidDueCount],
                ['depreciation.anomalyCount', row.anomalyCount],
                ['depreciation.blockingAnomalyCount', row.blockingAnomalyCount],
                ['depreciation.warningAnomalyCount', row.warningAnomalyCount],
                ['depreciation.dueMonthlyCharge', row.dueMonthlyCharge],
                ['depreciation.fixedDueMonthlyCharge', row.fixedDueMonthlyCharge],
                ['depreciation.prepaidDueMonthlyCharge', row.prepaidDueMonthlyCharge],
                ['depreciation.postedThisMonthTotal', row.postedThisMonthTotal],
                ['depreciation.closingNbv', row.closingNbv],
                ['depreciation.hasAnomalies', row.hasAnomalies],
                ['depreciation.needsReview', row.needsReview],
                ['depreciation.truncated', row.truncated],
                ['depreciation.hasData', row.hasData],
              ]);
              if (
                !evaluateFlowConditions(
                  flowConditions,
                  triggerMap,
                  FLOW_TRIGGER_SPECS['finance.depreciation.due'].fields,
                )
              ) {
                continue;
              }
              const idempotencyKey = `${keyPrefix}${row.runKey}`;
              if (await alreadyHasRun(idempotencyKey)) continue;
              candidates.push({
                triggerEventId: deterministicFlowUuid(`${ctx.orgId}:${idempotencyKey}`),
                triggerEventType: 'finance.depreciation.due',
                idempotencyKey,
                rawPayload: {
                  legalEntityId: row.legalEntityId,
                  month: row.month,
                },
              });
            }

            if (deprRows.length < pageSize) break;
            const last: FlowDepreciationDueCandidateShape = deprRows[deprRows.length - 1]!;
            afterLegalEntityId = last.legalEntityId;
          }
        }
        break;
      }

      case 'finance.recurring_sales.due': {
        if (!ctx.installed('finance')) break;
        const { rows: appRows } = await sql<{ enabled: boolean }>`
          SELECT ludy_kernel.org_app_on(${ctx.orgId}::uuid, 'finance') AS enabled`.execute(ctx.trx);
        if (appRows[0]?.enabled !== true) {
          break;
        }
        const actingUserId = flow.enabled_by ?? flow.created_by;
        if (!actingUserId) {
          break;
        }
        const actorCtx = await loadAutomationActorContext(ctx, actingUserId);
        if (
          !actorCtx ||
          !actorCtx.activeMember ||
          !actorCtx.accountActive ||
          (actorCtx.role !== 'owner' && actorCtx.role !== 'admin' && actorCtx.role !== 'member')
        ) {
          break;
        }
        let targetEntityIds: string[] | undefined;
        if (flow.legal_entity_id !== null) {
          if (!actorHasEntityAccess(actorCtx, flow.legal_entity_id)) {
            break;
          }
          targetEntityIds = [flow.legal_entity_id];
        } else if (!actorCtx.wholeOrg && actorCtx.role !== 'owner' && actorCtx.role !== 'admin') {
          if (actorCtx.legalEntityIds.length === 0) break;
          targetEntityIds = actorCtx.legalEntityIds.slice(0, 500);
        }
        const horizonDays = clampRecurringSalesHorizonDays(cfg.horizonDays);
        const keyPrefix = `sched:${flow.id}:rs:`;
        const { rows: existingRuns } = await sql<{ idempotency_key: string }>`
          SELECT r.idempotency_key
          FROM ludy_kernel.automation_flow_run r
          WHERE r.org_id = ${ctx.orgId}::uuid
            AND r.flow_id = ${flow.id}::uuid
            AND r.idempotency_key LIKE ${`${keyPrefix}%`}
            AND r.started_at >= pg_catalog.now() - interval '90 days'
          ORDER BY r.started_at DESC
          LIMIT 2000`.execute(ctx.trx);
        const excludeRunKeys: string[] = [];
        for (const runRow of existingRuns) {
          if (runRow.idempotency_key.startsWith(keyPrefix)) {
            excludeRunKeys.push(runRow.idempotency_key.slice(keyPrefix.length).toLowerCase());
          }
        }
        const parsedConditions = zFlowConditions.safeParse(flow.conditions);
        const flowConditions: FlowConditions = parsedConditions.success
          ? parsedConditions.data
          : { combinator: 'and', rules: [] };
        const pageSize = flowConditions.rules.length > 0 ? 50 : Math.min(50, effectiveLimit * 5);
        const maxPages = 20;
        let afterLegalEntityId: string | null = null;
        for (let page = 0; page < maxPages && candidates.length < effectiveLimit; page += 1) {
          const curEntityId: string | null = afterLegalEntityId;
          const lookup: Lookup<FlowRecurringSalesDueCandidateShape[]> =
            await ctx.query<FlowRecurringSalesDueCandidateShape[]>(
              'finance.flow.recurring_sales_due_candidates_eval',
              {
                ...(flow.legal_entity_id !== null
                  ? { legalEntityId: flow.legal_entity_id }
                  : targetEntityIds
                    ? { legalEntityIds: targetEntityIds }
                    : {}),
                horizonDays,
                limit: pageSize,
                excludeRunKeys,
                ...(curEntityId ? { afterLegalEntityId: curEntityId } : {}),
              },
            );
          if (lookup.status !== 'ok') {
            break;
          }
          const rsRows: FlowRecurringSalesDueCandidateShape[] = lookup.value;
          if (rsRows.length === 0) break;

          for (const row of rsRows) {
            if (candidates.length >= effectiveLimit) break;
            if (!row.hasData || !row.runKey) {
              continue;
            }
            // Evaluate flow conditions per active, non-excluded bucket in priority order
            // so a rejected higher-priority bucket never masks a lower-priority matching bucket
            // and CONDITIONS_NOT_MET never burns dedup keys (#14219, #14271).
            const candidateBuckets =
              row.matchingBuckets && row.matchingBuckets.length > 0
                ? row.matchingBuckets
                : [row.bucket];
            const compactEntity = row.legalEntityId.replace(/-/g, '').toLowerCase();
            for (const candidateBucket of candidateBuckets) {
              const triggerMap = new Map<string, unknown>([
                ['recurringSales.legalEntityId', row.legalEntityId],
                ['recurringSales.asOfDate', row.asOfDate],
                ['recurringSales.period', row.period],
                ['recurringSales.horizonDays', row.horizonDays],
                ['recurringSales.currency', row.currency],
                ['recurringSales.bucket', candidateBucket],
                ['recurringSales.bucketLabel', flowRecurringSalesBucketLabel(candidateBucket, 'vi')],
                ['recurringSales.activeScheduleCount', row.activeScheduleCount],
                ['recurringSales.pausedScheduleCount', row.pausedScheduleCount],
                ['recurringSales.endedScheduleCount', row.endedScheduleCount],
                ['recurringSales.dueTodayCount', row.dueTodayCount],
                ['recurringSales.dueWithinHorizonCount', row.dueWithinHorizonCount],
                ['recurringSales.dueWithinHorizonTotal', row.dueWithinHorizonTotal],
                ['recurringSales.unissuedCount', row.unissuedCount],
                ['recurringSales.unissuedTotal', row.unissuedTotal],
                ['recurringSales.overdueCount', row.overdueCount],
                ['recurringSales.failedRunCount', row.failedRunCount],
                ['recurringSales.needsReview', row.needsReview],
                ['recurringSales.truncated', row.truncated],
                ['recurringSales.hasData', row.hasData],
              ]);
              if (
                !evaluateFlowConditions(
                  flowConditions,
                  triggerMap,
                  FLOW_TRIGGER_SPECS['finance.recurring_sales.due'].fields,
                )
              ) {
                continue;
              }
              const bucketRunKey = `${compactEntity}:${candidateBucket}:${row.period}`;
              const idempotencyKey = `${keyPrefix}${bucketRunKey}`;
              if (await alreadyHasRun(idempotencyKey)) continue;
              candidates.push({
                triggerEventId: deterministicFlowUuid(`${ctx.orgId}:${idempotencyKey}`),
                triggerEventType: 'finance.recurring_sales.due',
                idempotencyKey,
                rawPayload: {
                  legalEntityId: row.legalEntityId,
                  asOfDate: row.asOfDate,
                  bucket: candidateBucket,
                },
              });
              break;
            }
          }

          if (rsRows.length < pageSize) break;
          const last: FlowRecurringSalesDueCandidateShape = rsRows[rsRows.length - 1]!;
          afterLegalEntityId = last.legalEntityId;
        }
        break;
      }

      case 'finance.stock_lot.expiring_soon': {
        if (!ctx.installed('finance')) break;
        const { rows: appRows } = await sql<{ enabled: boolean }>`
          SELECT ludy_kernel.org_app_on(${ctx.orgId}::uuid, 'finance') AS enabled`.execute(ctx.trx);
        if (appRows[0]?.enabled !== true) {
          break;
        }
        const actingUserId = flow.enabled_by ?? flow.created_by;
        if (!actingUserId) {
          break;
        }
        const actorCtx = await loadAutomationActorContext(ctx, actingUserId);
        if (
          !actorCtx ||
          !actorCtx.activeMember ||
          !actorCtx.accountActive ||
          (actorCtx.role !== 'owner' && actorCtx.role !== 'admin' && actorCtx.role !== 'member')
        ) {
          break;
        }
        let targetEntityIds: string[] | undefined;
        if (flow.legal_entity_id !== null) {
          if (!actorHasEntityAccess(actorCtx, flow.legal_entity_id)) {
            break;
          }
          targetEntityIds = [flow.legal_entity_id];
        } else if (!actorCtx.wholeOrg && actorCtx.role !== 'owner' && actorCtx.role !== 'admin') {
          if (actorCtx.legalEntityIds.length === 0) break;
          targetEntityIds = actorCtx.legalEntityIds.slice(0, 500);
        }
        const warnDays = parseOptionalStockLotWarnDays(cfg.warnDays);
        const keyPrefix = `sched:${flow.id}:lot:`;
        const { rows: existingRuns } = await sql<{
          idempotency_key: string;
          started_at: Date;
          status: string;
        }>`
          SELECT r.idempotency_key, r.started_at, r.status
          FROM ludy_kernel.automation_flow_run r
          WHERE r.org_id = ${ctx.orgId}::uuid
            AND r.flow_id = ${flow.id}::uuid
            AND r.idempotency_key LIKE ${`${keyPrefix}%`}
            AND r.started_at >= pg_catalog.now() - interval '90 days'
          ORDER BY r.started_at DESC
          LIMIT 2000`.execute(ctx.trx);
        const excludeRunKeys: string[] = [];
        const lastRunByEntityBucket: Array<{
          legalEntityId: string;
          bucket: 'expired' | 'expiring';
          startedAt: string;
          warnDays?: number | null;
        }> = [];
        const seenEntityBuckets = new Set<string>();
        const alertedStatuses = new Set([
          'succeeded',
          'partial',
          'running',
          'waiting_ai',
          'waiting_approval',
        ]);
        const lotKeyRe = /^([0-9a-f]{32}):(expired|expiring):\d{4}-\d{2}(?::w(\d{1,3}))?(?::[0-9a-f]{16})?$/;
        for (const runRow of existingRuns) {
          if (!runRow.idempotency_key.startsWith(keyPrefix)) continue;
          const runKey = runRow.idempotency_key.slice(keyPrefix.length).toLowerCase();
          excludeRunKeys.push(runKey);
          if (!alertedStatuses.has(runRow.status)) continue;
          const match = lotKeyRe.exec(runKey);
          if (match && lastRunByEntityBucket.length < 500) {
            const hex = match[1]!;
            const b = match[2] as 'expired' | 'expiring';
            const parsedWarn = match[3] ? Number(match[3]) : null;
            const validWarn =
              parsedWarn !== null &&
              Number.isInteger(parsedWarn) &&
              parsedWarn >= 1 &&
              parsedWarn <= STOCK_EXPIRY_WARN_DAYS_MAX
                ? parsedWarn
                : null;
            const entityKey = `${hex}:${b}`;
            if (!seenEntityBuckets.has(entityKey)) {
              seenEntityBuckets.add(entityKey);
              const entityUuid = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
              lastRunByEntityBucket.push({
                legalEntityId: entityUuid,
                bucket: b,
                startedAt: runRow.started_at.toISOString(),
                warnDays: validWarn,
              });
            }
          }
        }
        const parsedConditions = zFlowConditions.safeParse(flow.conditions);
        const flowConditions: FlowConditions = parsedConditions.success
          ? parsedConditions.data
          : { combinator: 'and', rules: [] };
        const pageSize = flowConditions.rules.length > 0 ? 50 : Math.min(50, effectiveLimit * 5);
        const maxPages = 20;
        let afterLegalEntityId: string | null = null;
        for (let page = 0; page < maxPages && candidates.length < effectiveLimit; page += 1) {
          const curEntityId: string | null = afterLegalEntityId;
          const lookup: Lookup<FlowStockLotExpiringCandidateShape[]> =
            await ctx.query<FlowStockLotExpiringCandidateShape[]>(
              'finance.flow.stock_lot_expiring_candidates_eval',
              {
                ...(flow.legal_entity_id !== null
                  ? { legalEntityId: flow.legal_entity_id }
                  : targetEntityIds
                    ? { legalEntityIds: targetEntityIds }
                    : {}),
                ...(warnDays !== undefined ? { warnDays } : {}),
                limit: pageSize,
                excludeRunKeys,
                ...(lastRunByEntityBucket.length > 0 ? { lastRunByEntityBucket } : {}),
                ...(curEntityId ? { afterLegalEntityId: curEntityId } : {}),
              },
            );
          if (lookup.status !== 'ok') {
            break;
          }
          const lotRows: FlowStockLotExpiringCandidateShape[] = lookup.value;
          if (lotRows.length === 0) break;

          for (const row of lotRows) {
            if (candidates.length >= effectiveLimit) break;
            if (!row.hasData || !row.runKey) {
              continue;
            }
            // Evaluate flow conditions per active, non-excluded bucket in priority order
            // so a rejected higher-priority bucket never masks a lower-priority matching bucket
            // and CONDITIONS_NOT_MET never burns dedup keys (#14219, #14272).
            const candidateBuckets =
              row.matchingBuckets && row.matchingBuckets.length > 0
                ? row.matchingBuckets
                : [row.bucket];
            const compactEntity = row.legalEntityId.replace(/-/g, '').toLowerCase();
            for (const candidateBucket of candidateBuckets) {
              const triggerMap = new Map<string, unknown>([
                ['stockLot.legalEntityId', row.legalEntityId],
                ['stockLot.asOfDate', row.asOfDate],
                ['stockLot.period', row.period],
                ['stockLot.warnDays', row.warnDays],
                ['stockLot.bucket', candidateBucket],
                ['stockLot.bucketLabel', flowStockLotExpiringBucketLabel(candidateBucket, 'vi')],
                ['stockLot.expiredCount', row.expiredCount],
                ['stockLot.expiringCount', row.expiringCount],
                ['stockLot.totalFlaggedCount', row.totalFlaggedCount],
                ['stockLot.needsReview', row.needsReview],
                ['stockLot.hasData', row.hasData],
              ]);
              if (
                !evaluateFlowConditions(
                  flowConditions,
                  triggerMap,
                  FLOW_TRIGGER_SPECS['finance.stock_lot.expiring_soon'].fields,
                )
              ) {
                continue;
              }
              const bucketRunKey =
                row.bucketRunKeys?.[candidateBucket] ??
                (candidateBucket === row.bucket
                  ? row.runKey
                  : `${compactEntity}:${candidateBucket}:${row.period}`);
              const idempotencyKey = `${keyPrefix}${bucketRunKey}`;
              if (await alreadyHasRun(idempotencyKey)) continue;
              candidates.push({
                triggerEventId: deterministicFlowUuid(`${ctx.orgId}:${idempotencyKey}`),
                triggerEventType: 'finance.stock_lot.expiring_soon',
                idempotencyKey,
                rawPayload: {
                  legalEntityId: row.legalEntityId,
                  asOfDate: row.asOfDate,
                  bucket: candidateBucket,
                },
              });
              break;
            }
          }

          if (lotRows.length < pageSize) break;
          const last: FlowStockLotExpiringCandidateShape = lotRows[lotRows.length - 1]!;
          afterLegalEntityId = last.legalEntityId;
        }
        break;
      }

      case 'finance.fct.unassessed_due': {
        if (!ctx.installed('finance')) break;
        const { rows: appRows } = await sql<{ enabled: boolean }>`
          SELECT ludy_kernel.org_app_on(${ctx.orgId}::uuid, 'finance') AS enabled`.execute(ctx.trx);
        if (appRows[0]?.enabled !== true) {
          break;
        }
        const actingUserId = flow.enabled_by ?? flow.created_by;
        if (!actingUserId) {
          break;
        }
        const actorCtx = await loadAutomationActorContext(ctx, actingUserId);
        if (
          !actorCtx ||
          !actorCtx.activeMember ||
          !actorCtx.accountActive ||
          (actorCtx.role !== 'owner' && actorCtx.role !== 'admin' && actorCtx.role !== 'member')
        ) {
          break;
        }
        let targetEntityIds: string[] | undefined;
        if (flow.legal_entity_id !== null) {
          if (!actorHasEntityAccess(actorCtx, flow.legal_entity_id)) {
            break;
          }
          targetEntityIds = [flow.legal_entity_id];
        } else if (!actorCtx.wholeOrg && actorCtx.role !== 'owner' && actorCtx.role !== 'admin') {
          if (actorCtx.legalEntityIds.length === 0) break;
          targetEntityIds = actorCtx.legalEntityIds.slice(0, 500);
        }
        const keyPrefix = `sched:${flow.id}:fct:`;
        const { rows: existingRuns } = await sql<{ idempotency_key: string }>`
          SELECT r.idempotency_key
          FROM ludy_kernel.automation_flow_run r
          WHERE r.org_id = ${ctx.orgId}::uuid
            AND r.flow_id = ${flow.id}::uuid
            AND r.idempotency_key LIKE ${`${keyPrefix}%`}
            AND r.started_at >= pg_catalog.now() - interval '90 days'
          ORDER BY r.started_at DESC
          LIMIT 2000`.execute(ctx.trx);
        const excludeRunKeys: string[] = [];
        for (const runRow of existingRuns) {
          if (runRow.idempotency_key.startsWith(keyPrefix)) {
            excludeRunKeys.push(runRow.idempotency_key.slice(keyPrefix.length).toLowerCase());
          }
        }
        const parsedConditions = zFlowConditions.safeParse(flow.conditions);
        const flowConditions: FlowConditions = parsedConditions.success
          ? parsedConditions.data
          : { combinator: 'and', rules: [] };
        const pageSize = flowConditions.rules.length > 0 ? 50 : Math.min(50, effectiveLimit * 5);
        const maxPages = 20;
        let afterLegalEntityId: string | null = null;
        for (let page = 0; page < maxPages && candidates.length < effectiveLimit; page += 1) {
          const curEntityId: string | null = afterLegalEntityId;
          const lookup: Lookup<FlowFctUnassessedDueCandidateShape[]> =
            await ctx.query<FlowFctUnassessedDueCandidateShape[]>(
              'finance.flow.fct_unassessed_candidates_eval',
              {
                ...(flow.legal_entity_id !== null
                  ? { legalEntityId: flow.legal_entity_id }
                  : targetEntityIds
                    ? { legalEntityIds: targetEntityIds }
                    : {}),
                limit: pageSize,
                excludeRunKeys,
                ...(curEntityId ? { afterLegalEntityId: curEntityId } : {}),
              },
            );
          if (lookup.status !== 'ok') {
            break;
          }
          const fctRows: FlowFctUnassessedDueCandidateShape[] = lookup.value;
          if (fctRows.length === 0) break;

          for (const row of fctRows) {
            if (candidates.length >= effectiveLimit) break;
            if (!row.hasData || !row.runKey) {
              continue;
            }
            // Evaluate flow conditions per active, non-excluded (period, bucket) entry in priority
            // order so a rejected higher-priority period/bucket never masks a lower-priority match
            // and CONDITIONS_NOT_MET never burns dedup keys (#14219, #14297).
            const candidateEntries: readonly FlowFctUnassessedDueEntryShape[] =
              row.matchingEntries && row.matchingEntries.length > 0
                ? row.matchingEntries
                : [
                    {
                      period: row.period,
                      bucket: row.bucket,
                      unassessedCount: row.unassessedCount,
                      unassessedTotalVnd: row.unassessedTotalVnd,
                      draftCount: row.draftCount,
                      postedCount: row.postedCount,
                      voidedCount: row.voidedCount,
                      assessmentCount: row.assessmentCount,
                      assessedBaseVnd: row.assessedBaseVnd,
                      citAmountVnd: row.citAmountVnd,
                      vatAmountVnd: row.vatAmountVnd,
                      totalTaxVnd: row.totalTaxVnd,
                      filingLifecycle: row.filingLifecycle,
                      hasReceipt: row.hasReceipt,
                      truncated: row.truncated,
                      runKey: row.runKey,
                    },
                  ];
            for (const entry of candidateEntries) {
              const triggerMap = new Map<string, unknown>([
                ['fct.legalEntityId', row.legalEntityId],
                ['fct.asOfDate', row.asOfDate],
                ['fct.period', entry.period],
                ['fct.currency', row.currency],
                ['fct.liabilityAccount', row.liabilityAccount],
                ['fct.bucket', entry.bucket],
                ['fct.bucketLabel', flowFctUnassessedBucketLabel(entry.bucket, 'vi')],
                ['fct.unassessedCount', entry.unassessedCount],
                ['fct.unassessedTotalVnd', entry.unassessedTotalVnd],
                ['fct.draftCount', entry.draftCount],
                ['fct.postedCount', entry.postedCount],
                ['fct.voidedCount', entry.voidedCount],
                ['fct.assessmentCount', entry.assessmentCount],
                ['fct.assessedBaseVnd', entry.assessedBaseVnd],
                ['fct.citAmountVnd', entry.citAmountVnd],
                ['fct.vatAmountVnd', entry.vatAmountVnd],
                ['fct.totalTaxVnd', entry.totalTaxVnd],
                ['fct.filingLifecycle', entry.filingLifecycle],
                ['fct.hasReceipt', entry.hasReceipt],
                ['fct.needsReview', row.needsReview],
                ['fct.truncated', entry.truncated],
                ['fct.hasData', row.hasData],
              ]);
              if (
                !evaluateFlowConditions(
                  flowConditions,
                  triggerMap,
                  FLOW_TRIGGER_SPECS['finance.fct.unassessed_due'].fields,
                )
              ) {
                continue;
              }
              const bucketRunKey = entry.runKey;
              const idempotencyKey = `${keyPrefix}${bucketRunKey}`;
              if (await alreadyHasRun(idempotencyKey)) continue;
              candidates.push({
                triggerEventId: deterministicFlowUuid(`${ctx.orgId}:${idempotencyKey}`),
                triggerEventType: 'finance.fct.unassessed_due',
                idempotencyKey,
                rawPayload: {
                  legalEntityId: row.legalEntityId,
                  asOfDate: row.asOfDate,
                  period: entry.period,
                  bucket: entry.bucket,
                },
              });
              break;
            }
          }

          if (fctRows.length < pageSize) break;
          const last: FlowFctUnassessedDueCandidateShape = fctRows[fctRows.length - 1]!;
          afterLegalEntityId = last.legalEntityId;
        }
        break;
      }

      case 'finance.missing_invoices.detected': {
        if (!ctx.installed('finance')) break;
        const { rows: appRows } = await sql<{ enabled: boolean }>`
          SELECT ludy_kernel.org_app_on(${ctx.orgId}::uuid, 'finance') AS enabled`.execute(ctx.trx);
        if (appRows[0]?.enabled !== true) {
          break;
        }
        const actingUserId = flow.enabled_by ?? flow.created_by;
        if (!actingUserId) {
          break;
        }
        const actorCtx = await loadAutomationActorContext(ctx, actingUserId);
        if (
          !actorCtx ||
          !actorCtx.activeMember ||
          !actorCtx.accountActive ||
          (actorCtx.role !== 'owner' && actorCtx.role !== 'admin' && actorCtx.role !== 'member')
        ) {
          break;
        }
        let targetEntityIds: string[] | undefined;
        if (flow.legal_entity_id !== null) {
          if (!actorHasEntityAccess(actorCtx, flow.legal_entity_id)) {
            break;
          }
          targetEntityIds = [flow.legal_entity_id];
        } else if (!actorCtx.wholeOrg && actorCtx.role !== 'owner' && actorCtx.role !== 'admin') {
          if (actorCtx.legalEntityIds.length === 0) break;
          targetEntityIds = actorCtx.legalEntityIds.slice(0, 500);
        }
        const keyPrefix = `sched:${flow.id}:minv:`;
        const { rows: existingRuns } = await sql<{ idempotency_key: string }>`
          SELECT r.idempotency_key
          FROM ludy_kernel.automation_flow_run r
          WHERE r.org_id = ${ctx.orgId}::uuid
            AND r.flow_id = ${flow.id}::uuid
            AND r.idempotency_key LIKE ${`${keyPrefix}%`}
            AND r.started_at >= pg_catalog.now() - interval '90 days'
          ORDER BY r.started_at DESC
          LIMIT 2000`.execute(ctx.trx);
        const excludeRunKeys: string[] = [];
        for (const runRow of existingRuns) {
          if (runRow.idempotency_key.startsWith(keyPrefix)) {
            excludeRunKeys.push(runRow.idempotency_key.slice(keyPrefix.length).toLowerCase());
          }
        }
        const parsedConditions = zFlowConditions.safeParse(flow.conditions);
        const flowConditions: FlowConditions = parsedConditions.success
          ? parsedConditions.data
          : { combinator: 'and', rules: [] };
        const pageSize = flowConditions.rules.length > 0 ? 50 : Math.min(50, effectiveLimit * 5);
        const maxPages = 20;
        let afterLegalEntityId: string | null = null;
        for (let page = 0; page < maxPages && candidates.length < effectiveLimit; page += 1) {
          const curEntityId: string | null = afterLegalEntityId;
          const lookup: Lookup<FlowMissingInvoicesCandidateShape[]> =
            await ctx.query<FlowMissingInvoicesCandidateShape[]>(
              'finance.flow.missing_invoices_candidates_eval',
              {
                ...(flow.legal_entity_id !== null
                  ? { legalEntityId: flow.legal_entity_id }
                  : targetEntityIds
                    ? { legalEntityIds: targetEntityIds }
                    : {}),
                limit: pageSize,
                excludeRunKeys,
                ...(curEntityId ? { afterLegalEntityId: curEntityId } : {}),
              },
            );
          if (lookup.status !== 'ok') {
            break;
          }
          const minvRows: FlowMissingInvoicesCandidateShape[] = lookup.value;
          if (minvRows.length === 0) break;

          for (const row of minvRows) {
            if (candidates.length >= effectiveLimit) break;
            if (!row.hasData || !row.runKey) {
              continue;
            }
            // Evaluate flow conditions per active, non-excluded (period, bucket) entry in priority
            // order so a rejected higher-priority period/bucket never masks a lower-priority match
            // and CONDITIONS_NOT_MET never burns dedup keys (#14219, #14298).
            const candidateEntries: readonly FlowMissingInvoicesEntryShape[] =
              row.matchingEntries && row.matchingEntries.length > 0
                ? row.matchingEntries
                : [
                    {
                      period: row.period,
                      bucket: row.bucket,
                      missingCount: row.missingCount,
                      missingTotalVnd: row.missingTotalVnd,
                      missingForeignCount: row.missingForeignCount,
                      missingUnvaluedCount: row.missingUnvaluedCount,
                      amountMismatchCount: row.amountMismatchCount,
                      amountMismatchTotalVnd: row.amountMismatchTotalVnd,
                      amountMismatchForeignCount: row.amountMismatchForeignCount,
                      inInboxCount: row.inInboxCount,
                      voidInLudyCount: row.voidInLudyCount,
                      portalInvoiceCount: row.portalInvoiceCount,
                      matchedCount: row.matchedCount,
                      totalFlaggedCount: row.totalFlaggedCount,
                      hasSkippedRows: row.hasSkippedRows,
                      truncated: row.truncated,
                      runKey: row.runKey,
                    },
                  ];
            for (const entry of candidateEntries) {
              const triggerMap = new Map<string, unknown>([
                ['missingInvoices.legalEntityId', row.legalEntityId],
                ['missingInvoices.asOfDate', row.asOfDate],
                ['missingInvoices.period', entry.period],
                ['missingInvoices.currency', row.currency],
                ['missingInvoices.bucket', entry.bucket],
                ['missingInvoices.bucketLabel', flowMissingInvoicesBucketLabel(entry.bucket, 'vi')],
                ['missingInvoices.missingCount', entry.missingCount],
                ['missingInvoices.missingTotalVnd', entry.missingTotalVnd],
                ['missingInvoices.missingForeignCount', entry.missingForeignCount],
                ['missingInvoices.missingUnvaluedCount', entry.missingUnvaluedCount],
                ['missingInvoices.amountMismatchCount', entry.amountMismatchCount],
                ['missingInvoices.amountMismatchTotalVnd', entry.amountMismatchTotalVnd],
                ['missingInvoices.amountMismatchForeignCount', entry.amountMismatchForeignCount],
                ['missingInvoices.inInboxCount', entry.inInboxCount],
                ['missingInvoices.voidInLudyCount', entry.voidInLudyCount],
                ['missingInvoices.portalInvoiceCount', entry.portalInvoiceCount],
                ['missingInvoices.matchedCount', entry.matchedCount],
                ['missingInvoices.totalFlaggedCount', entry.totalFlaggedCount],
                ['missingInvoices.hasSkippedRows', entry.hasSkippedRows],
                ['missingInvoices.needsReview', row.needsReview],
                ['missingInvoices.truncated', entry.truncated],
                ['missingInvoices.hasData', row.hasData],
              ]);
              if (
                !evaluateFlowConditions(
                  flowConditions,
                  triggerMap,
                  FLOW_TRIGGER_SPECS['finance.missing_invoices.detected'].fields,
                )
              ) {
                continue;
              }
              const bucketRunKey = entry.runKey;
              const idempotencyKey = `${keyPrefix}${bucketRunKey}`;
              if (await alreadyHasRun(idempotencyKey)) continue;
              candidates.push({
                triggerEventId: deterministicFlowUuid(`${ctx.orgId}:${idempotencyKey}`),
                triggerEventType: 'finance.missing_invoices.detected',
                idempotencyKey,
                rawPayload: {
                  legalEntityId: row.legalEntityId,
                  asOfDate: row.asOfDate,
                  period: entry.period,
                  bucket: entry.bucket,
                },
              });
              break;
            }
          }

          if (minvRows.length < pageSize) break;
          const last: FlowMissingInvoicesCandidateShape = minvRows[minvRows.length - 1]!;
          afterLegalEntityId = last.legalEntityId;
        }
        break;
      }

      case 'finance.document_request.overdue': {
        if (!ctx.installed('finance')) break;
        const { rows: appRows } = await sql<{ enabled: boolean }>`
          SELECT ludy_kernel.org_app_on(${ctx.orgId}::uuid, 'finance') AS enabled`.execute(ctx.trx);
        if (appRows[0]?.enabled !== true) {
          break;
        }
        const actingUserId = flow.enabled_by ?? flow.created_by;
        if (!actingUserId) {
          break;
        }
        const actorCtx = await loadAutomationActorContext(ctx, actingUserId);
        if (
          !actorCtx ||
          !actorCtx.activeMember ||
          !actorCtx.accountActive ||
          (actorCtx.role !== 'owner' && actorCtx.role !== 'admin' && actorCtx.role !== 'member')
        ) {
          break;
        }
        let targetEntityIds: string[] | undefined;
        if (flow.legal_entity_id !== null) {
          if (!actorHasEntityAccess(actorCtx, flow.legal_entity_id)) {
            break;
          }
          targetEntityIds = [flow.legal_entity_id];
        } else if (!actorCtx.wholeOrg && actorCtx.role !== 'owner' && actorCtx.role !== 'admin') {
          if (actorCtx.legalEntityIds.length === 0) break;
          targetEntityIds = actorCtx.legalEntityIds.slice(0, 500);
        }
        const keyPrefix = `sched:${flow.id}:docreq:`;
        const { rows: existingRuns } = await sql<{ idempotency_key: string }>`
          SELECT r.idempotency_key
          FROM ludy_kernel.automation_flow_run r
          WHERE r.org_id = ${ctx.orgId}::uuid
            AND r.flow_id = ${flow.id}::uuid
            AND r.idempotency_key LIKE ${`${keyPrefix}%`}
            AND r.started_at >= pg_catalog.now() - interval '90 days'
          ORDER BY r.started_at DESC
          LIMIT 2000`.execute(ctx.trx);
        const excludeRunKeys: string[] = [];
        for (const runRow of existingRuns) {
          if (runRow.idempotency_key.startsWith(keyPrefix)) {
            excludeRunKeys.push(runRow.idempotency_key.slice(keyPrefix.length).toLowerCase());
          }
        }
        const parsedConditions = zFlowConditions.safeParse(flow.conditions);
        const flowConditions: FlowConditions = parsedConditions.success
          ? parsedConditions.data
          : { combinator: 'and', rules: [] };
        const pageSize = flowConditions.rules.length > 0 ? 50 : Math.min(50, effectiveLimit * 5);
        const maxPages = 20;
        let afterLegalEntityId: string | null = null;
        for (let page = 0; page < maxPages && candidates.length < effectiveLimit; page += 1) {
          const curEntityId: string | null = afterLegalEntityId;
          const lookup: Lookup<FlowDocumentRequestOverdueCandidateShape[]> =
            await ctx.query<FlowDocumentRequestOverdueCandidateShape[]>(
              'finance.flow.document_request_overdue_eval',
              {
                ...(flow.legal_entity_id !== null
                  ? { legalEntityId: flow.legal_entity_id }
                  : targetEntityIds
                    ? { legalEntityIds: targetEntityIds }
                    : {}),
                limit: pageSize,
                excludeRunKeys,
                ...(curEntityId ? { afterLegalEntityId: curEntityId } : {}),
              },
            );
          if (lookup.status !== 'ok') {
            break;
          }
          const docReqRows: FlowDocumentRequestOverdueCandidateShape[] = lookup.value;
          if (docReqRows.length === 0) break;

          for (const row of docReqRows) {
            if (candidates.length >= effectiveLimit) break;
            if (!row.hasData || !row.runKey) {
              continue;
            }
            // Evaluate flow conditions per active, non-excluded bucket in priority order
            // so a rejected higher-priority bucket never masks a lower-priority match
            // and CONDITIONS_NOT_MET never burns dedup keys (#14219, #14334).
            const candidateEntries: readonly FlowDocumentRequestOverdueEntryShape[] =
              row.matchingEntries && row.matchingEntries.length > 0
                ? row.matchingEntries
                : [
                    {
                      period: row.period,
                      bucket: row.bucket,
                      bucketRequestCount: row.bucketRequestCount,
                      overdueRequestCount: row.overdueRequestCount,
                      bucketD1to3Count: row.bucketD1to3Count,
                      bucketD4to7Count: row.bucketD4to7Count,
                      bucketD8PlusCount: row.bucketD8PlusCount,
                      openItemCount: row.openItemCount,
                      pendingItemCount: row.pendingItemCount,
                      receivedItemCount: row.receivedItemCount,
                      receivedPendingReviewCount: row.receivedPendingReviewCount,
                      reminderDueCount: row.reminderDueCount,
                      hasActiveLinkCount: row.hasActiveLinkCount,
                      channelEmailCount: row.channelEmailCount,
                      channelLinkCount: row.channelLinkCount,
                      channelZaloCopyCount: row.channelZaloCopyCount,
                      maxDaysOverdue: row.maxDaysOverdue,
                      oldestDueDate: row.oldestDueDate,
                      runKey: row.runKey,
                    },
                  ];
            for (const entry of candidateEntries) {
              const triggerMap = new Map<string, unknown>([
                ['documentRequest.legalEntityId', row.legalEntityId],
                ['documentRequest.asOfDate', row.asOfDate],
                ['documentRequest.period', entry.period],
                ['documentRequest.bucket', entry.bucket],
                ['documentRequest.bucketLabel', flowDocumentRequestOverdueBucketLabel(entry.bucket, 'vi')],
                ['documentRequest.bucketRequestCount', entry.bucketRequestCount],
                ['documentRequest.overdueRequestCount', entry.overdueRequestCount],
                ['documentRequest.bucketD1to3Count', entry.bucketD1to3Count],
                ['documentRequest.bucketD4to7Count', entry.bucketD4to7Count],
                ['documentRequest.bucketD8PlusCount', entry.bucketD8PlusCount],
                ['documentRequest.openItemCount', entry.openItemCount],
                ['documentRequest.pendingItemCount', entry.pendingItemCount],
                ['documentRequest.receivedItemCount', entry.receivedItemCount],
                ['documentRequest.receivedPendingReviewCount', entry.receivedPendingReviewCount],
                ['documentRequest.reminderDueCount', entry.reminderDueCount],
                ['documentRequest.hasActiveLinkCount', entry.hasActiveLinkCount],
                ['documentRequest.channelEmailCount', entry.channelEmailCount],
                ['documentRequest.channelLinkCount', entry.channelLinkCount],
                ['documentRequest.channelZaloCopyCount', entry.channelZaloCopyCount],
                ['documentRequest.maxDaysOverdue', entry.maxDaysOverdue],
                ['documentRequest.oldestDueDate', entry.oldestDueDate],
                ['documentRequest.needsReview', row.needsReview],
                ['documentRequest.hasData', row.hasData],
              ]);
              if (
                !evaluateFlowConditions(
                  flowConditions,
                  triggerMap,
                  FLOW_TRIGGER_SPECS['finance.document_request.overdue'].fields,
                )
              ) {
                continue;
              }
              const bucketRunKey = entry.runKey;
              const idempotencyKey = `${keyPrefix}${bucketRunKey}`;
              if (await alreadyHasRun(idempotencyKey)) continue;
              candidates.push({
                triggerEventId: deterministicFlowUuid(`${ctx.orgId}:${idempotencyKey}`),
                triggerEventType: 'finance.document_request.overdue',
                idempotencyKey,
                rawPayload: {
                  legalEntityId: row.legalEntityId,
                  asOfDate: row.asOfDate,
                  period: entry.period,
                  bucket: entry.bucket,
                },
              });
              break;
            }
          }

          if (docReqRows.length < pageSize) break;
          const last: FlowDocumentRequestOverdueCandidateShape = docReqRows[docReqRows.length - 1]!;
          afterLegalEntityId = last.legalEntityId;
        }
        break;
      }

      case 'finance.balance_confirmation.disputed_unhandled': {
        if (!ctx.installed('finance')) break;
        const { rows: appRows } = await sql<{ enabled: boolean }>`
          SELECT ludy_kernel.org_app_on(${ctx.orgId}::uuid, 'finance') AS enabled`.execute(ctx.trx);
        if (appRows[0]?.enabled !== true) {
          break;
        }
        const actingUserId = flow.enabled_by ?? flow.created_by;
        if (!actingUserId) {
          break;
        }
        const actorCtx = await loadAutomationActorContext(ctx, actingUserId);
        if (
          !actorCtx ||
          !actorCtx.activeMember ||
          !actorCtx.accountActive ||
          (actorCtx.role !== 'owner' && actorCtx.role !== 'admin' && actorCtx.role !== 'member')
        ) {
          break;
        }
        let targetEntityIds: string[] | undefined;
        if (flow.legal_entity_id !== null) {
          if (!actorHasEntityAccess(actorCtx, flow.legal_entity_id)) {
            break;
          }
          targetEntityIds = [flow.legal_entity_id];
        } else if (!actorCtx.wholeOrg && actorCtx.role !== 'owner' && actorCtx.role !== 'admin') {
          if (actorCtx.legalEntityIds.length === 0) break;
          targetEntityIds = actorCtx.legalEntityIds.slice(0, 500);
        }
        const keyPrefix = `sched:${flow.id}:balconf:`;
        const { rows: existingRuns } = await sql<{ idempotency_key: string }>`
          SELECT r.idempotency_key
          FROM ludy_kernel.automation_flow_run r
          WHERE r.org_id = ${ctx.orgId}::uuid
            AND r.flow_id = ${flow.id}::uuid
            AND r.idempotency_key LIKE ${`${keyPrefix}%`}
            AND r.started_at >= pg_catalog.now() - interval '90 days'
          ORDER BY r.started_at DESC
          LIMIT 2000`.execute(ctx.trx);
        const excludeRunKeys: string[] = [];
        for (const runRow of existingRuns) {
          if (runRow.idempotency_key.startsWith(keyPrefix)) {
            excludeRunKeys.push(runRow.idempotency_key.slice(keyPrefix.length).toLowerCase());
          }
        }
        const parsedConditions = zFlowConditions.safeParse(flow.conditions);
        const flowConditions: FlowConditions = parsedConditions.success
          ? parsedConditions.data
          : { combinator: 'and', rules: [] };
        const pageSize = flowConditions.rules.length > 0 ? 50 : Math.min(50, effectiveLimit * 5);
        const maxPages = 20;
        let afterLegalEntityId: string | null = null;
        for (let page = 0; page < maxPages && candidates.length < effectiveLimit; page += 1) {
          const curEntityId: string | null = afterLegalEntityId;
          const lookup: Lookup<FlowBalanceConfirmationDisputedCandidateShape[]> =
            await ctx.query<FlowBalanceConfirmationDisputedCandidateShape[]>(
              'finance.flow.balance_confirmation_disputed_eval',
              {
                ...(flow.legal_entity_id !== null
                  ? { legalEntityId: flow.legal_entity_id }
                  : targetEntityIds
                    ? { legalEntityIds: targetEntityIds }
                    : {}),
                limit: pageSize,
                excludeRunKeys,
                ...(curEntityId ? { afterLegalEntityId: curEntityId } : {}),
              },
            );
          if (lookup.status !== 'ok') {
            break;
          }
          const balConfRows: FlowBalanceConfirmationDisputedCandidateShape[] = lookup.value;
          if (balConfRows.length === 0) break;

          for (const row of balConfRows) {
            if (candidates.length >= effectiveLimit) break;
            if (!row.hasData || !row.runKey) {
              continue;
            }
            // Evaluate flow conditions per active, non-excluded bucket in priority order
            // so a rejected higher-priority bucket never masks a lower-priority match
            // and CONDITIONS_NOT_MET never burns dedup keys (#14219, #14410).
            const candidateEntries: readonly FlowBalanceConfirmationDisputedEntryShape[] =
              row.matchingEntries && row.matchingEntries.length > 0
                ? row.matchingEntries
                : [
                    {
                      period: row.period,
                      bucket: row.bucket,
                      bucketRequestCount: row.bucketRequestCount,
                      disputedTotalCount: row.disputedTotalCount,
                      triageFailedCount: row.triageFailedCount,
                      triagePendingStaleCount: row.triagePendingStaleCount,
                      disputedD4to7Count: row.disputedD4to7Count,
                      disputedD8PlusCount: row.disputedD8PlusCount,
                      triageCompletedCount: row.triageCompletedCount,
                      direction131Count: row.direction131Count,
                      direction331Count: row.direction331Count,
                      maxDaysDisputed: row.maxDaysDisputed,
                      oldestRespondedDate: row.oldestRespondedDate,
                      runKey: row.runKey,
                    },
                  ];
            for (const entry of candidateEntries) {
              const triggerMap = new Map<string, unknown>([
                ['balanceConfirmation.legalEntityId', row.legalEntityId],
                ['balanceConfirmation.asOfDate', row.asOfDate],
                ['balanceConfirmation.period', entry.period],
                ['balanceConfirmation.bucket', entry.bucket],
                [
                  'balanceConfirmation.bucketLabel',
                  flowBalanceConfirmationDisputedBucketLabel(entry.bucket, 'vi'),
                ],
                ['balanceConfirmation.bucketRequestCount', entry.bucketRequestCount],
                ['balanceConfirmation.disputedTotalCount', entry.disputedTotalCount],
                ['balanceConfirmation.triageFailedCount', entry.triageFailedCount],
                ['balanceConfirmation.triagePendingStaleCount', entry.triagePendingStaleCount],
                ['balanceConfirmation.disputedD4to7Count', entry.disputedD4to7Count],
                ['balanceConfirmation.disputedD8PlusCount', entry.disputedD8PlusCount],
                ['balanceConfirmation.triageCompletedCount', entry.triageCompletedCount],
                ['balanceConfirmation.direction131Count', entry.direction131Count],
                ['balanceConfirmation.direction331Count', entry.direction331Count],
                ['balanceConfirmation.maxDaysDisputed', entry.maxDaysDisputed],
                ['balanceConfirmation.oldestRespondedDate', entry.oldestRespondedDate],
                ['balanceConfirmation.needsReview', row.needsReview],
                ['balanceConfirmation.hasData', row.hasData],
              ]);
              if (
                !evaluateFlowConditions(
                  flowConditions,
                  triggerMap,
                  FLOW_TRIGGER_SPECS['finance.balance_confirmation.disputed_unhandled'].fields,
                )
              ) {
                continue;
              }
              const bucketRunKey = entry.runKey;
              const idempotencyKey = `${keyPrefix}${bucketRunKey}`;
              if (await alreadyHasRun(idempotencyKey)) continue;
              candidates.push({
                triggerEventId: deterministicFlowUuid(`${ctx.orgId}:${idempotencyKey}`),
                triggerEventType: 'finance.balance_confirmation.disputed_unhandled',
                idempotencyKey,
                rawPayload: {
                  legalEntityId: row.legalEntityId,
                  asOfDate: row.asOfDate,
                  period: entry.period,
                  bucket: entry.bucket,
                },
              });
              break;
            }
          }

          if (balConfRows.length < pageSize) break;
          const last: FlowBalanceConfirmationDisputedCandidateShape =
            balConfRows[balConfRows.length - 1]!;
          afterLegalEntityId = last.legalEntityId;
        }
        break;
      }

      case 'finance.einvoice_notice.pending_followup': {
        if (!ctx.installed('finance')) break;
        const { rows: appRows } = await sql<{ enabled: boolean }>`
          SELECT ludy_kernel.org_app_on(${ctx.orgId}::uuid, 'finance') AS enabled`.execute(ctx.trx);
        if (appRows[0]?.enabled !== true) {
          break;
        }
        // VN-only gating: global localization pack orgs emit zero candidates.
        const { rows: tenantRows } = await sql<{ localization_pack: string | null }>`
          SELECT localization_pack FROM ludy_kernel.tenant WHERE org_id = ${ctx.orgId}::uuid`.execute(ctx.trx);
        if ((tenantRows[0]?.localization_pack ?? 'vn').trim().toLowerCase() === 'global') {
          break;
        }
        const actingUserId = flow.enabled_by ?? flow.created_by;
        if (!actingUserId) {
          break;
        }
        const actorCtx = await loadAutomationActorContext(ctx, actingUserId);
        if (
          !actorCtx ||
          !actorCtx.activeMember ||
          !actorCtx.accountActive ||
          (actorCtx.role !== 'owner' && actorCtx.role !== 'admin' && actorCtx.role !== 'member')
        ) {
          break;
        }
        let targetEntityIds: string[] | undefined;
        if (flow.legal_entity_id !== null) {
          if (!actorHasEntityAccess(actorCtx, flow.legal_entity_id)) {
            break;
          }
          targetEntityIds = [flow.legal_entity_id];
        } else if (!actorCtx.wholeOrg && actorCtx.role !== 'owner' && actorCtx.role !== 'admin') {
          if (actorCtx.legalEntityIds.length === 0) break;
          targetEntityIds = actorCtx.legalEntityIds.slice(0, 500);
        }
        const keyPrefix = `sched:${flow.id}:einvnotice:`;
        const { rows: existingRuns } = await sql<{ idempotency_key: string }>`
          SELECT r.idempotency_key
          FROM ludy_kernel.automation_flow_run r
          WHERE r.org_id = ${ctx.orgId}::uuid
            AND r.flow_id = ${flow.id}::uuid
            AND r.idempotency_key LIKE ${`${keyPrefix}%`}
            AND r.started_at >= pg_catalog.now() - interval '90 days'
          ORDER BY r.started_at DESC
          LIMIT 2000`.execute(ctx.trx);
        const excludeRunKeys: string[] = [];
        for (const runRow of existingRuns) {
          if (runRow.idempotency_key.startsWith(keyPrefix)) {
            excludeRunKeys.push(runRow.idempotency_key.slice(keyPrefix.length).toLowerCase());
          }
        }
        const parsedConditions = zFlowConditions.safeParse(flow.conditions);
        const flowConditions: FlowConditions = parsedConditions.success
          ? parsedConditions.data
          : { combinator: 'and', rules: [] };
        const pageSize = flowConditions.rules.length > 0 ? 50 : Math.min(50, effectiveLimit * 5);
        const maxPages = 20;
        let afterLegalEntityId: string | null = null;
        for (let page = 0; page < maxPages && candidates.length < effectiveLimit; page += 1) {
          const curEntityId: string | null = afterLegalEntityId;
          const lookup: Lookup<FlowEinvoiceNoticePendingCandidateShape[]> =
            await ctx.query<FlowEinvoiceNoticePendingCandidateShape[]>(
              'finance.flow.einvoice_notice_pending_eval',
              {
                ...(flow.legal_entity_id !== null
                  ? { legalEntityId: flow.legal_entity_id }
                  : targetEntityIds
                    ? { legalEntityIds: targetEntityIds }
                    : {}),
                limit: pageSize,
                excludeRunKeys,
                ...(curEntityId ? { afterLegalEntityId: curEntityId } : {}),
              },
            );
          if (lookup.status !== 'ok') {
            break;
          }
          const noticeRows: FlowEinvoiceNoticePendingCandidateShape[] = lookup.value;
          if (noticeRows.length === 0) break;

          for (const row of noticeRows) {
            if (candidates.length >= effectiveLimit) break;
            if (!row.hasData || !row.runKey) {
              continue;
            }
            // Evaluate flow conditions per active, non-excluded bucket in priority order
            // so a rejected higher-priority bucket never masks a lower-priority match
            // and CONDITIONS_NOT_MET never burns dedup keys (#14219, #14436).
            const candidateEntries: readonly FlowEinvoiceNoticePendingEntryShape[] =
              row.matchingEntries && row.matchingEntries.length > 0
                ? row.matchingEntries
                : [
                    {
                      period: row.period,
                      bucket: row.bucket,
                      bucketNoticeCount: row.bucketNoticeCount,
                      pendingTotalCount: row.pendingTotalCount,
                      buyerNoticeTodoCount: row.buyerNoticeTodoCount,
                      buyerNoticeMailLinkedCount: row.buyerNoticeMailLinkedCount,
                      formTodoCount: row.formTodoCount,
                      bothTodoCount: row.bothTodoCount,
                      fieldBuyerNameCount: row.fieldBuyerNameCount,
                      fieldBuyerAddressCount: row.fieldBuyerAddressCount,
                      fieldAmountInWordsCount: row.fieldAmountInWordsCount,
                      bucketD1to3Count: row.bucketD1to3Count,
                      bucketD4to7Count: row.bucketD4to7Count,
                      bucketD8PlusCount: row.bucketD8PlusCount,
                      maxDaysPending: row.maxDaysPending,
                      oldestCreatedDate: row.oldestCreatedDate,
                      runKey: row.runKey,
                    },
                  ];
            for (const entry of candidateEntries) {
              const triggerMap = new Map<string, unknown>([
                ['einvoiceNotice.legalEntityId', row.legalEntityId],
                ['einvoiceNotice.asOfDate', row.asOfDate],
                ['einvoiceNotice.period', entry.period],
                ['einvoiceNotice.bucket', entry.bucket],
                [
                  'einvoiceNotice.bucketLabel',
                  flowEinvoiceNoticePendingBucketLabel(entry.bucket, 'vi'),
                ],
                ['einvoiceNotice.bucketNoticeCount', entry.bucketNoticeCount],
                ['einvoiceNotice.pendingTotalCount', entry.pendingTotalCount],
                ['einvoiceNotice.buyerNoticeTodoCount', entry.buyerNoticeTodoCount],
                ['einvoiceNotice.buyerNoticeMailLinkedCount', entry.buyerNoticeMailLinkedCount],
                ['einvoiceNotice.formTodoCount', entry.formTodoCount],
                ['einvoiceNotice.bothTodoCount', entry.bothTodoCount],
                ['einvoiceNotice.fieldBuyerNameCount', entry.fieldBuyerNameCount],
                ['einvoiceNotice.fieldBuyerAddressCount', entry.fieldBuyerAddressCount],
                ['einvoiceNotice.fieldAmountInWordsCount', entry.fieldAmountInWordsCount],
                ['einvoiceNotice.bucketD1to3Count', entry.bucketD1to3Count],
                ['einvoiceNotice.bucketD4to7Count', entry.bucketD4to7Count],
                ['einvoiceNotice.bucketD8PlusCount', entry.bucketD8PlusCount],
                ['einvoiceNotice.maxDaysPending', entry.maxDaysPending],
                ['einvoiceNotice.oldestCreatedDate', entry.oldestCreatedDate],
                ['einvoiceNotice.needsReview', row.needsReview],
                ['einvoiceNotice.hasData', row.hasData],
              ]);
              if (
                !evaluateFlowConditions(
                  flowConditions,
                  triggerMap,
                  FLOW_TRIGGER_SPECS['finance.einvoice_notice.pending_followup'].fields,
                )
              ) {
                continue;
              }
              const bucketRunKey = entry.runKey;
              const idempotencyKey = `${keyPrefix}${bucketRunKey}`;
              if (await alreadyHasRun(idempotencyKey)) continue;
              candidates.push({
                triggerEventId: deterministicFlowUuid(`${ctx.orgId}:${idempotencyKey}`),
                triggerEventType: 'finance.einvoice_notice.pending_followup',
                idempotencyKey,
                rawPayload: {
                  legalEntityId: row.legalEntityId,
                  asOfDate: row.asOfDate,
                  period: entry.period,
                  bucket: entry.bucket,
                },
              });
              break;
            }
          }

          if (noticeRows.length < pageSize) break;
          const last: FlowEinvoiceNoticePendingCandidateShape =
            noticeRows[noticeRows.length - 1]!;
          afterLegalEntityId = last.legalEntityId;
        }
        break;
      }

      case 'finance.misa_amis_push.attention_needed': {
        if (!ctx.installed('finance')) break;
        const { rows: appRows } = await sql<{ enabled: boolean }>`
          SELECT ludy_kernel.org_app_on(${ctx.orgId}::uuid, 'finance') AS enabled`.execute(ctx.trx);
        if (appRows[0]?.enabled !== true) {
          break;
        }
        const actingUserId = flow.enabled_by ?? flow.created_by;
        if (!actingUserId) {
          break;
        }
        const actorCtx = await loadAutomationActorContext(ctx, actingUserId);
        if (
          !actorCtx ||
          !actorCtx.activeMember ||
          !actorCtx.accountActive ||
          (actorCtx.role !== 'owner' && actorCtx.role !== 'admin' && actorCtx.role !== 'member')
        ) {
          break;
        }
        let targetEntityIds: string[] | undefined;
        if (flow.legal_entity_id !== null) {
          if (!actorHasEntityAccess(actorCtx, flow.legal_entity_id)) {
            break;
          }
          targetEntityIds = [flow.legal_entity_id];
        } else if (!actorCtx.wholeOrg && actorCtx.role !== 'owner' && actorCtx.role !== 'admin') {
          if (actorCtx.legalEntityIds.length === 0) break;
          targetEntityIds = actorCtx.legalEntityIds.slice(0, 500);
        }
        const keyPrefix = `sched:${flow.id}:misapush:`;
        const { rows: existingRuns } = await sql<{
          idempotency_key: string;
          status: string;
          reason_code: string | null;
          next_step_index: number;
          has_completed_step: boolean;
        }>`
          SELECT
            r.idempotency_key,
            r.status,
            r.reason_code,
            r.next_step_index,
            EXISTS (
              SELECT 1
              FROM ludy_kernel.automation_flow_step_run s
              WHERE s.org_id = r.org_id
                AND s.run_id = r.id
                AND s.status IN ('succeeded', 'waiting_approval')
            ) AS has_completed_step
          FROM ludy_kernel.automation_flow_run r
          WHERE r.org_id = ${ctx.orgId}::uuid
            AND r.flow_id = ${flow.id}::uuid
            AND r.idempotency_key LIKE ${`${keyPrefix}%`}
            AND r.started_at >= pg_catalog.now() - interval '90 days'
          ORDER BY r.started_at DESC
          LIMIT 2000`.execute(ctx.trx);
        const misaPushKeyRe =
          /^([0-9a-f]{32}:(ambiguous_over_3d|sent_over_24h|failed_or_refused|stuck_queued_or_sending):\d{4}-\d{2})(?::r(\d{1,3}))?$/;
        const MAX_STUCK_UNREADABLE_ATTEMPTS = 12;
        const consumedBaseKeys = new Set<string>();
        const excludeRunKeysSet = new Set<string>();
        const unreadableCountByBase = new Map<string, number>();
        const maxSuffixByBase = new Map<string, number>();
        for (const runRow of existingRuns) {
          if (!runRow.idempotency_key.startsWith(keyPrefix)) continue;
          const tail = runRow.idempotency_key.slice(keyPrefix.length).toLowerCase();
          const match = misaPushKeyRe.exec(tail);
          if (!match) {
            excludeRunKeysSet.add(tail);
            continue;
          }
          const baseKey = match[1]!;
          const bucket = match[2]!;
          const suffixNum = match[3] ? Number.parseInt(match[3], 10) : 0;
          // Short-lived stuck_queued_or_sending rows that clear before step 0 hydrates finish
          // blocked/RECORD_UNREADABLE with zero completed steps; avoid consuming the monthly
          // dedup key until a genuine run executes, a step completes (including on resume /
          // action-before-AI flows), or the bounded retry cap is reached (#14452).
          const isStuckUnreadable =
            bucket === 'stuck_queued_or_sending' &&
            runRow.status === 'blocked' &&
            runRow.reason_code === 'RECORD_UNREADABLE' &&
            runRow.next_step_index === 0 &&
            !runRow.has_completed_step;
          if (!isStuckUnreadable) {
            consumedBaseKeys.add(baseKey);
            continue;
          }
          const nextCount = (unreadableCountByBase.get(baseKey) ?? 0) + 1;
          unreadableCountByBase.set(baseKey, nextCount);
          const prevMax = maxSuffixByBase.get(baseKey) ?? -1;
          if (suffixNum > prevMax) {
            maxSuffixByBase.set(baseKey, suffixNum);
          }
        }
        for (const [baseKey, count] of unreadableCountByBase.entries()) {
          const maxSuffix = maxSuffixByBase.get(baseKey) ?? 0;
          if (count >= MAX_STUCK_UNREADABLE_ATTEMPTS || maxSuffix >= 999) {
            consumedBaseKeys.add(baseKey);
          }
        }
        for (const baseKey of consumedBaseKeys) {
          excludeRunKeysSet.add(baseKey);
        }
        const excludeRunKeys = Array.from(excludeRunKeysSet);
        const parsedConditions = zFlowConditions.safeParse(flow.conditions);
        const flowConditions: FlowConditions = parsedConditions.success
          ? parsedConditions.data
          : { combinator: 'and', rules: [] };
        const pageSize = flowConditions.rules.length > 0 ? 50 : Math.min(50, effectiveLimit * 5);
        const maxPages = 20;
        let afterLegalEntityId: string | null = null;
        for (let page = 0; page < maxPages && candidates.length < effectiveLimit; page += 1) {
          const curEntityId: string | null = afterLegalEntityId;
          const lookup: Lookup<FlowMisaAmisPushAttentionCandidateShape[]> =
            await ctx.query<FlowMisaAmisPushAttentionCandidateShape[]>(
              'finance.flow.misa_amis_push_attention_eval',
              {
                ...(flow.legal_entity_id !== null
                  ? { legalEntityId: flow.legal_entity_id }
                  : targetEntityIds
                    ? { legalEntityIds: targetEntityIds }
                    : {}),
                limit: pageSize,
                excludeRunKeys,
                ...(curEntityId ? { afterLegalEntityId: curEntityId } : {}),
              },
            );
          if (lookup.status !== 'ok') {
            break;
          }
          const pushRows: FlowMisaAmisPushAttentionCandidateShape[] = lookup.value;
          if (pushRows.length === 0) break;

          for (const row of pushRows) {
            if (candidates.length >= effectiveLimit) break;
            if (!row.hasData || !row.runKey) {
              continue;
            }
            // Evaluate flow conditions per active, non-excluded bucket in priority order
            // so a rejected higher-priority bucket never masks a lower-priority match
            // and CONDITIONS_NOT_MET never burns dedup keys (#14219, #14433).
            const candidateEntries: readonly FlowMisaAmisPushAttentionEntryShape[] =
              row.matchingEntries && row.matchingEntries.length > 0
                ? row.matchingEntries
                : [
                    {
                      period: row.period,
                      bucket: row.bucket,
                      bucketPushCount: row.bucketPushCount,
                      attentionTotalCount: row.attentionTotalCount,
                      ambiguousOver3dCount: row.ambiguousOver3dCount,
                      sentOver24hCount: row.sentOver24hCount,
                      failedOrRefusedCount: row.failedOrRefusedCount,
                      failedCount: row.failedCount,
                      refusedCount: row.refusedCount,
                      stuckQueuedOrSendingCount: row.stuckQueuedOrSendingCount,
                      stuckQueuedCount: row.stuckQueuedCount,
                      stuckSendingCount: row.stuckSendingCount,
                      cashVoucherCount: row.cashVoucherCount,
                      purchaseDocumentCount: row.purchaseDocumentCount,
                      salesDocumentCount: row.salesDocumentCount,
                      maxDaysPending: row.maxDaysPending,
                      oldestPendingDate: row.oldestPendingDate,
                      runKey: row.runKey,
                    },
                  ];
            for (const entry of candidateEntries) {
              const triggerMap = new Map<string, unknown>([
                ['misaAmisPush.legalEntityId', row.legalEntityId],
                ['misaAmisPush.asOfDate', row.asOfDate],
                ['misaAmisPush.period', entry.period],
                ['misaAmisPush.bucket', entry.bucket],
                [
                  'misaAmisPush.bucketLabel',
                  flowMisaAmisPushAttentionBucketLabel(entry.bucket, 'vi'),
                ],
                ['misaAmisPush.bucketPushCount', entry.bucketPushCount],
                ['misaAmisPush.attentionTotalCount', entry.attentionTotalCount],
                ['misaAmisPush.ambiguousOver3dCount', entry.ambiguousOver3dCount],
                ['misaAmisPush.sentOver24hCount', entry.sentOver24hCount],
                ['misaAmisPush.failedOrRefusedCount', entry.failedOrRefusedCount],
                ['misaAmisPush.failedCount', entry.failedCount],
                ['misaAmisPush.refusedCount', entry.refusedCount],
                ['misaAmisPush.stuckQueuedOrSendingCount', entry.stuckQueuedOrSendingCount],
                ['misaAmisPush.stuckQueuedCount', entry.stuckQueuedCount],
                ['misaAmisPush.stuckSendingCount', entry.stuckSendingCount],
                ['misaAmisPush.cashVoucherCount', entry.cashVoucherCount],
                ['misaAmisPush.purchaseDocumentCount', entry.purchaseDocumentCount],
                ['misaAmisPush.salesDocumentCount', entry.salesDocumentCount],
                ['misaAmisPush.maxDaysPending', entry.maxDaysPending],
                ['misaAmisPush.oldestPendingDate', entry.oldestPendingDate],
                ['misaAmisPush.needsReview', row.needsReview],
                ['misaAmisPush.hasData', row.hasData],
              ]);
              if (
                !evaluateFlowConditions(
                  flowConditions,
                  triggerMap,
                  FLOW_TRIGGER_SPECS['finance.misa_amis_push.attention_needed'].fields,
                )
              ) {
                continue;
              }
              const bucketRunKey = entry.runKey;
              const normalizedRunKey = bucketRunKey.toLowerCase();
              const unreadableCount = unreadableCountByBase.get(normalizedRunKey) ?? 0;
              const idempotencyKey =
                unreadableCount > 0 && entry.bucket === 'stuck_queued_or_sending'
                  ? `${keyPrefix}${normalizedRunKey}:r${Math.max(
                      unreadableCount,
                      (maxSuffixByBase.get(normalizedRunKey) ?? -1) + 1,
                    )}`
                  : `${keyPrefix}${bucketRunKey}`;
              if (await alreadyHasRun(idempotencyKey)) continue;
              candidates.push({
                triggerEventId: deterministicFlowUuid(`${ctx.orgId}:${idempotencyKey}`),
                triggerEventType: 'finance.misa_amis_push.attention_needed',
                idempotencyKey,
                rawPayload: {
                  legalEntityId: row.legalEntityId,
                  asOfDate: row.asOfDate,
                  period: entry.period,
                  bucket: entry.bucket,
                },
              });
              break;
            }
          }

          if (pushRows.length < pageSize) break;
          const last: FlowMisaAmisPushAttentionCandidateShape =
            pushRows[pushRows.length - 1]!;
          afterLegalEntityId = last.legalEntityId;
        }
        break;
      }

      case 'finance.bank_feed.sync_attention': {
        if (!ctx.installed('finance')) break;
        const { rows: appRows } = await sql<{ enabled: boolean }>`
          SELECT ludy_kernel.org_app_on(${ctx.orgId}::uuid, 'finance') AS enabled`.execute(ctx.trx);
        if (appRows[0]?.enabled !== true) {
          break;
        }
        const actingUserId = flow.enabled_by ?? flow.created_by;
        if (!actingUserId) {
          break;
        }
        const actorCtx = await loadAutomationActorContext(ctx, actingUserId);
        if (
          !actorCtx ||
          !actorCtx.activeMember ||
          !actorCtx.accountActive ||
          (actorCtx.role !== 'owner' && actorCtx.role !== 'admin' && actorCtx.role !== 'member')
        ) {
          break;
        }
        let targetEntityIds: string[] | undefined;
        if (flow.legal_entity_id !== null) {
          if (!actorHasEntityAccess(actorCtx, flow.legal_entity_id)) {
            break;
          }
          targetEntityIds = [flow.legal_entity_id];
        } else if (!actorCtx.wholeOrg && actorCtx.role !== 'owner' && actorCtx.role !== 'admin') {
          if (actorCtx.legalEntityIds.length === 0) break;
          targetEntityIds = actorCtx.legalEntityIds.slice(0, 500);
        }
        const keyPrefix = `sched:${flow.id}:bankfeed:`;
        const { rows: existingRuns } = await sql<{ idempotency_key: string }>`
          SELECT r.idempotency_key
          FROM ludy_kernel.automation_flow_run r
          WHERE r.org_id = ${ctx.orgId}::uuid
            AND r.flow_id = ${flow.id}::uuid
            AND r.idempotency_key LIKE ${`${keyPrefix}%`}
            AND r.started_at >= pg_catalog.now() - interval '90 days'
          ORDER BY r.started_at DESC
          LIMIT 2000`.execute(ctx.trx);
        const excludeRunKeys: string[] = [];
        for (const runRow of existingRuns) {
          if (runRow.idempotency_key.startsWith(keyPrefix)) {
            excludeRunKeys.push(runRow.idempotency_key.slice(keyPrefix.length).toLowerCase());
          }
        }
        const parsedConditions = zFlowConditions.safeParse(flow.conditions);
        const flowConditions: FlowConditions = parsedConditions.success
          ? parsedConditions.data
          : { combinator: 'and', rules: [] };
        const pageSize = flowConditions.rules.length > 0 ? 50 : Math.min(50, effectiveLimit * 5);
        const maxPages = 20;
        let afterLegalEntityId: string | null = null;
        for (let page = 0; page < maxPages && candidates.length < effectiveLimit; page += 1) {
          const curEntityId: string | null = afterLegalEntityId;
          const lookup: Lookup<FlowBankFeedSyncAttentionCandidateShape[]> =
            await ctx.query<FlowBankFeedSyncAttentionCandidateShape[]>(
              'finance.flow.bank_feed_sync_attention_eval',
              {
                ...(flow.legal_entity_id !== null
                  ? { legalEntityId: flow.legal_entity_id }
                  : targetEntityIds
                    ? { legalEntityIds: targetEntityIds }
                    : {}),
                limit: pageSize,
                excludeRunKeys,
                ...(curEntityId ? { afterLegalEntityId: curEntityId } : {}),
              },
            );
          if (lookup.status !== 'ok') {
            break;
          }
          const feedRows: FlowBankFeedSyncAttentionCandidateShape[] = lookup.value;
          if (feedRows.length === 0) break;

          for (const row of feedRows) {
            if (candidates.length >= effectiveLimit) break;
            if (!row.hasData || !row.runKey) {
              continue;
            }
            // Evaluate flow conditions per active, non-excluded bucket in priority order
            // so a rejected higher-priority bucket never masks a lower-priority match
            // and CONDITIONS_NOT_MET never burns dedup keys (#14219, #14459).
            const candidateEntries: readonly FlowBankFeedSyncAttentionEntryShape[] =
              row.matchingEntries && row.matchingEntries.length > 0
                ? row.matchingEntries
                : [
                    {
                      period: row.period,
                      bucket: row.bucket,
                      bucketAccountCount: row.bucketAccountCount,
                      attentionTotalCount: row.attentionTotalCount,
                      actionRequiredCount: row.actionRequiredCount,
                      connectionInactiveCount: row.connectionInactiveCount,
                      credentialsCount: row.credentialsCount,
                      clockCount: row.clockCount,
                      configCount: row.configCount,
                      badPageCount: row.badPageCount,
                      tooManyLinesCount: row.tooManyLinesCount,
                      transientFailureCount: row.transientFailureCount,
                      rateLimitedCount: row.rateLimitedCount,
                      upstreamCount: row.upstreamCount,
                      staleOrNeverSyncedCount: row.staleOrNeverSyncedCount,
                      staleSyncedCount: row.staleSyncedCount,
                      neverSyncedCount: row.neverSyncedCount,
                      maxDaysStale: row.maxDaysStale,
                      oldestPendingDate: row.oldestPendingDate,
                      runKey: row.runKey,
                    },
                  ];
            for (const entry of candidateEntries) {
              const triggerMap = new Map<string, unknown>([
                ['bankFeed.legalEntityId', row.legalEntityId],
                ['bankFeed.asOfDate', row.asOfDate],
                ['bankFeed.period', entry.period],
                ['bankFeed.bucket', entry.bucket],
                [
                  'bankFeed.bucketLabel',
                  flowBankFeedSyncAttentionBucketLabel(entry.bucket, 'vi'),
                ],
                ['bankFeed.bucketAccountCount', entry.bucketAccountCount],
                ['bankFeed.attentionTotalCount', entry.attentionTotalCount],
                ['bankFeed.actionRequiredCount', entry.actionRequiredCount],
                ['bankFeed.connectionInactiveCount', entry.connectionInactiveCount],
                ['bankFeed.credentialsCount', entry.credentialsCount],
                ['bankFeed.clockCount', entry.clockCount],
                ['bankFeed.configCount', entry.configCount],
                ['bankFeed.badPageCount', entry.badPageCount],
                ['bankFeed.tooManyLinesCount', entry.tooManyLinesCount],
                ['bankFeed.transientFailureCount', entry.transientFailureCount],
                ['bankFeed.rateLimitedCount', entry.rateLimitedCount],
                ['bankFeed.upstreamCount', entry.upstreamCount],
                ['bankFeed.staleOrNeverSyncedCount', entry.staleOrNeverSyncedCount],
                ['bankFeed.staleSyncedCount', entry.staleSyncedCount],
                ['bankFeed.neverSyncedCount', entry.neverSyncedCount],
                ['bankFeed.maxDaysStale', entry.maxDaysStale],
                ['bankFeed.oldestPendingDate', entry.oldestPendingDate],
                ['bankFeed.needsReview', row.needsReview],
                ['bankFeed.hasData', row.hasData],
              ]);
              if (
                !evaluateFlowConditions(
                  flowConditions,
                  triggerMap,
                  FLOW_TRIGGER_SPECS['finance.bank_feed.sync_attention'].fields,
                )
              ) {
                continue;
              }
              const bucketRunKey = entry.runKey;
              const idempotencyKey = `${keyPrefix}${bucketRunKey}`;
              if (await alreadyHasRun(idempotencyKey)) continue;
              candidates.push({
                triggerEventId: deterministicFlowUuid(`${ctx.orgId}:${idempotencyKey}`),
                triggerEventType: 'finance.bank_feed.sync_attention',
                idempotencyKey,
                rawPayload: {
                  legalEntityId: row.legalEntityId,
                  asOfDate: row.asOfDate,
                  period: entry.period,
                  bucket: entry.bucket,
                },
              });
              break;
            }
          }

          if (feedRows.length < pageSize) break;
          const last: FlowBankFeedSyncAttentionCandidateShape =
            feedRows[feedRows.length - 1]!;
          afterLegalEntityId = last.legalEntityId;
        }
        break;
      }

      case 'finance.einvoice_draft.stuck_or_failed': {
        if (!ctx.installed('finance')) break;
        const { rows: appRows } = await sql<{ enabled: boolean }>`
          SELECT ludy_kernel.org_app_on(${ctx.orgId}::uuid, 'finance') AS enabled`.execute(ctx.trx);
        if (appRows[0]?.enabled !== true) {
          break;
        }
        const actingUserId = flow.enabled_by ?? flow.created_by;
        if (!actingUserId) {
          break;
        }
        const actorCtx = await loadAutomationActorContext(ctx, actingUserId);
        if (
          !actorCtx ||
          !actorCtx.activeMember ||
          !actorCtx.accountActive ||
          (actorCtx.role !== 'owner' && actorCtx.role !== 'admin' && actorCtx.role !== 'member')
        ) {
          break;
        }
        let targetEntityIds: string[] | undefined;
        if (flow.legal_entity_id !== null) {
          if (!actorHasEntityAccess(actorCtx, flow.legal_entity_id)) {
            break;
          }
          targetEntityIds = [flow.legal_entity_id];
        } else if (!actorCtx.wholeOrg && actorCtx.role !== 'owner' && actorCtx.role !== 'admin') {
          if (actorCtx.legalEntityIds.length === 0) break;
          targetEntityIds = actorCtx.legalEntityIds.slice(0, 500);
        }
        const keyPrefix = `sched:${flow.id}:einvdraft:`;
        const { rows: existingRuns } = await sql<{ idempotency_key: string }>`
          SELECT r.idempotency_key
          FROM ludy_kernel.automation_flow_run r
          WHERE r.org_id = ${ctx.orgId}::uuid
            AND r.flow_id = ${flow.id}::uuid
            AND r.idempotency_key LIKE ${`${keyPrefix}%`}
            AND r.started_at >= pg_catalog.now() - interval '90 days'
          ORDER BY r.started_at DESC
          LIMIT 2000`.execute(ctx.trx);
        const excludeRunKeys: string[] = [];
        for (const runRow of existingRuns) {
          if (runRow.idempotency_key.startsWith(keyPrefix)) {
            excludeRunKeys.push(runRow.idempotency_key.slice(keyPrefix.length).toLowerCase());
          }
        }
        const parsedConditions = zFlowConditions.safeParse(flow.conditions);
        const flowConditions: FlowConditions = parsedConditions.success
          ? parsedConditions.data
          : { combinator: 'and', rules: [] };
        const pageSize = flowConditions.rules.length > 0 ? 50 : Math.min(50, effectiveLimit * 5);
        const maxPages = 20;
        let afterLegalEntityId: string | null = null;
        for (let page = 0; page < maxPages && candidates.length < effectiveLimit; page += 1) {
          const curEntityId: string | null = afterLegalEntityId;
          const lookup: Lookup<FlowEinvoiceDraftHealthCandidateShape[]> =
            await ctx.query<FlowEinvoiceDraftHealthCandidateShape[]>(
              'finance.flow.einvoice_draft_health_eval',
              {
                ...(flow.legal_entity_id !== null
                  ? { legalEntityId: flow.legal_entity_id }
                  : targetEntityIds
                    ? { legalEntityIds: targetEntityIds }
                    : {}),
                limit: pageSize,
                excludeRunKeys,
                ...(curEntityId ? { afterLegalEntityId: curEntityId } : {}),
              },
            );
          if (lookup.status !== 'ok') {
            break;
          }
          const draftRows: FlowEinvoiceDraftHealthCandidateShape[] = lookup.value;
          if (draftRows.length === 0) break;

          for (const row of draftRows) {
            if (candidates.length >= effectiveLimit) break;
            if (!row.hasData || !row.runKey) {
              continue;
            }
            // Evaluate flow conditions per active, non-excluded bucket in priority order
            // so a rejected higher-priority bucket never masks a lower-priority match
            // and CONDITIONS_NOT_MET never burns dedup keys (#14219, #14457).
            const candidateEntries: readonly FlowEinvoiceDraftHealthEntryShape[] =
              row.matchingEntries && row.matchingEntries.length > 0
                ? row.matchingEntries
                : [
                    {
                      period: row.period,
                      bucket: row.bucket,
                      bucketDraftCount: row.bucketDraftCount,
                      attentionTotalCount: row.attentionTotalCount,
                      failedOrRejectedCount: row.failedOrRejectedCount,
                      failedCount: row.failedCount,
                      rejectedCount: row.rejectedCount,
                      releasedWithErrorCount: row.releasedWithErrorCount,
                      stuckSubmittingOrPendingCount: row.stuckSubmittingOrPendingCount,
                      stuckSubmittingCount: row.stuckSubmittingCount,
                      stuckPendingCount: row.stuckPendingCount,
                      issuedMissingFilesCount: row.issuedMissingFilesCount,
                      missingXmlCount: row.missingXmlCount,
                      missingPdfCount: row.missingPdfCount,
                      maxDaysPending: row.maxDaysPending,
                      oldestPendingDate: row.oldestPendingDate,
                      runKey: row.runKey,
                    },
                  ];
            for (const entry of candidateEntries) {
              const triggerMap = new Map<string, unknown>([
                ['einvoiceDraft.legalEntityId', row.legalEntityId],
                ['einvoiceDraft.asOfDate', row.asOfDate],
                ['einvoiceDraft.period', entry.period],
                ['einvoiceDraft.bucket', entry.bucket],
                [
                  'einvoiceDraft.bucketLabel',
                  flowEinvoiceDraftHealthBucketLabel(entry.bucket, 'vi'),
                ],
                ['einvoiceDraft.bucketDraftCount', entry.bucketDraftCount],
                ['einvoiceDraft.attentionTotalCount', entry.attentionTotalCount],
                ['einvoiceDraft.failedOrRejectedCount', entry.failedOrRejectedCount],
                ['einvoiceDraft.failedCount', entry.failedCount],
                ['einvoiceDraft.rejectedCount', entry.rejectedCount],
                ['einvoiceDraft.releasedWithErrorCount', entry.releasedWithErrorCount],
                [
                  'einvoiceDraft.stuckSubmittingOrPendingCount',
                  entry.stuckSubmittingOrPendingCount,
                ],
                ['einvoiceDraft.stuckSubmittingCount', entry.stuckSubmittingCount],
                ['einvoiceDraft.stuckPendingCount', entry.stuckPendingCount],
                ['einvoiceDraft.issuedMissingFilesCount', entry.issuedMissingFilesCount],
                ['einvoiceDraft.missingXmlCount', entry.missingXmlCount],
                ['einvoiceDraft.missingPdfCount', entry.missingPdfCount],
                ['einvoiceDraft.maxDaysPending', entry.maxDaysPending],
                ['einvoiceDraft.oldestPendingDate', entry.oldestPendingDate],
                ['einvoiceDraft.needsReview', row.needsReview],
                ['einvoiceDraft.hasData', row.hasData],
              ]);
              if (
                !evaluateFlowConditions(
                  flowConditions,
                  triggerMap,
                  FLOW_TRIGGER_SPECS['finance.einvoice_draft.stuck_or_failed'].fields,
                )
              ) {
                continue;
              }
              const bucketRunKey = entry.runKey;
              const idempotencyKey = `${keyPrefix}${bucketRunKey}`;
              if (await alreadyHasRun(idempotencyKey)) continue;
              candidates.push({
                triggerEventId: deterministicFlowUuid(`${ctx.orgId}:${idempotencyKey}`),
                triggerEventType: 'finance.einvoice_draft.stuck_or_failed',
                idempotencyKey,
                rawPayload: {
                  legalEntityId: row.legalEntityId,
                  asOfDate: row.asOfDate,
                  period: entry.period,
                  bucket: entry.bucket,
                },
              });
              break;
            }
          }

          if (draftRows.length < pageSize) break;
          const last: FlowEinvoiceDraftHealthCandidateShape = draftRows[draftRows.length - 1]!;
          afterLegalEntityId = last.legalEntityId;
        }
        break;
      }

      case 'finance.stock_count.draft_overdue': {
        if (!ctx.installed('finance')) break;
        const { rows: appRows } = await sql<{ enabled: boolean }>`
          SELECT ludy_kernel.org_app_on(${ctx.orgId}::uuid, 'finance') AS enabled`.execute(ctx.trx);
        if (appRows[0]?.enabled !== true) {
          break;
        }
        const actingUserId = flow.enabled_by ?? flow.created_by;
        if (!actingUserId) {
          break;
        }
        const actorCtx = await loadAutomationActorContext(ctx, actingUserId);
        if (
          !actorCtx ||
          !actorCtx.activeMember ||
          !actorCtx.accountActive ||
          (actorCtx.role !== 'owner' && actorCtx.role !== 'admin' && actorCtx.role !== 'member')
        ) {
          break;
        }
        let targetEntityIds: string[] | undefined;
        if (flow.legal_entity_id !== null) {
          if (!actorHasEntityAccess(actorCtx, flow.legal_entity_id)) {
            break;
          }
          targetEntityIds = [flow.legal_entity_id];
        } else if (!actorCtx.wholeOrg && actorCtx.role !== 'owner' && actorCtx.role !== 'admin') {
          if (actorCtx.legalEntityIds.length === 0) break;
          targetEntityIds = actorCtx.legalEntityIds.slice(0, 500);
        }
        const keyPrefix = `sched:${flow.id}:stockcnt:`;
        const { rows: existingRuns } = await sql<{ idempotency_key: string }>`
          SELECT r.idempotency_key
          FROM ludy_kernel.automation_flow_run r
          WHERE r.org_id = ${ctx.orgId}::uuid
            AND r.flow_id = ${flow.id}::uuid
            AND r.idempotency_key LIKE ${`${keyPrefix}%`}
            AND r.started_at >= pg_catalog.now() - interval '90 days'
          ORDER BY r.started_at DESC
          LIMIT 2000`.execute(ctx.trx);
        const excludeRunKeys: string[] = [];
        for (const runRow of existingRuns) {
          if (runRow.idempotency_key.startsWith(keyPrefix)) {
            excludeRunKeys.push(runRow.idempotency_key.slice(keyPrefix.length).toLowerCase());
          }
        }
        const parsedConditions = zFlowConditions.safeParse(flow.conditions);
        const flowConditions: FlowConditions = parsedConditions.success
          ? parsedConditions.data
          : { combinator: 'and', rules: [] };
        const pageSize = flowConditions.rules.length > 0 ? 50 : Math.min(50, effectiveLimit * 5);
        const maxPages = 20;
        let afterLegalEntityId: string | null = null;
        for (let page = 0; page < maxPages && candidates.length < effectiveLimit; page += 1) {
          const curEntityId: string | null = afterLegalEntityId;
          const lookup: Lookup<FlowStockCountDraftOverdueCandidateShape[]> =
            await ctx.query<FlowStockCountDraftOverdueCandidateShape[]>(
              'finance.flow.stock_count_draft_overdue_eval',
              {
                ...(flow.legal_entity_id !== null
                  ? { legalEntityId: flow.legal_entity_id }
                  : targetEntityIds
                    ? { legalEntityIds: targetEntityIds }
                    : {}),
                limit: pageSize,
                excludeRunKeys,
                ...(curEntityId ? { afterLegalEntityId: curEntityId } : {}),
              },
            );
          if (lookup.status !== 'ok') {
            break;
          }
          const stockRows: FlowStockCountDraftOverdueCandidateShape[] = lookup.value;
          if (stockRows.length === 0) break;

          for (const row of stockRows) {
            if (candidates.length >= effectiveLimit) break;
            if (!row.hasData || !row.runKey) {
              continue;
            }
            // Evaluate flow conditions per active, non-excluded age bucket in priority order
            // so a rejected higher-priority bucket never masks a lower-priority match
            // and CONDITIONS_NOT_MET never burns dedup keys (#14219, #14483).
            const candidateEntries: readonly FlowStockCountDraftOverdueEntryShape[] =
              row.matchingEntries && row.matchingEntries.length > 0
                ? row.matchingEntries
                : [
                    {
                      period: row.period,
                      bucket: row.bucket,
                      bucketDraftCount: row.bucketDraftCount,
                      attentionTotalCount: row.attentionTotalCount,
                      overdue30dCount: row.overdue30dCount,
                      overdue14dCount: row.overdue14dCount,
                      overdue7dCount: row.overdue7dCount,
                      priorMonthDraftCount: row.priorMonthDraftCount,
                      priorMonthTotalCount: row.priorMonthTotalCount,
                      closedMonthDraftCount: row.closedMonthDraftCount,
                      maxDaysOld: row.maxDaysOld,
                      oldestCountDate: row.oldestCountDate,
                      runKey: row.runKey,
                    },
                  ];
            for (const entry of candidateEntries) {
              const triggerMap = new Map<string, unknown>([
                ['stockCount.legalEntityId', row.legalEntityId],
                ['stockCount.asOfDate', row.asOfDate],
                ['stockCount.period', entry.period],
                ['stockCount.bucket', entry.bucket],
                [
                  'stockCount.bucketLabel',
                  flowStockCountDraftOverdueBucketLabel(entry.bucket, 'vi'),
                ],
                ['stockCount.bucketDraftCount', entry.bucketDraftCount],
                ['stockCount.attentionTotalCount', entry.attentionTotalCount],
                ['stockCount.overdue30dCount', entry.overdue30dCount],
                ['stockCount.overdue14dCount', entry.overdue14dCount],
                ['stockCount.overdue7dCount', entry.overdue7dCount],
                ['stockCount.priorMonthDraftCount', entry.priorMonthDraftCount],
                ['stockCount.priorMonthTotalCount', entry.priorMonthTotalCount],
                ['stockCount.closedMonthDraftCount', entry.closedMonthDraftCount],
                ['stockCount.maxDaysOld', entry.maxDaysOld],
                ['stockCount.oldestCountDate', entry.oldestCountDate],
                ['stockCount.needsReview', row.needsReview],
                ['stockCount.hasData', row.hasData],
              ]);
              if (
                !evaluateFlowConditions(
                  flowConditions,
                  triggerMap,
                  FLOW_TRIGGER_SPECS['finance.stock_count.draft_overdue'].fields,
                )
              ) {
                continue;
              }
              const bucketRunKey = entry.runKey;
              const idempotencyKey = `${keyPrefix}${bucketRunKey}`;
              if (await alreadyHasRun(idempotencyKey)) continue;
              candidates.push({
                triggerEventId: deterministicFlowUuid(`${ctx.orgId}:${idempotencyKey}`),
                triggerEventType: 'finance.stock_count.draft_overdue',
                idempotencyKey,
                rawPayload: {
                  legalEntityId: row.legalEntityId,
                  asOfDate: row.asOfDate,
                  period: entry.period,
                  bucket: entry.bucket,
                },
              });
              break;
            }
          }

          if (stockRows.length < pageSize) break;
          const last: FlowStockCountDraftOverdueCandidateShape = stockRows[stockRows.length - 1]!;
          afterLegalEntityId = last.legalEntityId;
        }
        break;
      }

      case 'finance.disbursement_batch.attention_needed': {
        if (!ctx.installed('finance')) break;
        const { rows: appRows } = await sql<{ enabled: boolean }>`
          SELECT ludy_kernel.org_app_on(${ctx.orgId}::uuid, 'finance') AS enabled`.execute(ctx.trx);
        if (appRows[0]?.enabled !== true) {
          break;
        }
        const actingUserId = flow.enabled_by ?? flow.created_by;
        if (!actingUserId) {
          break;
        }
        const actorCtx = await loadAutomationActorContext(ctx, actingUserId);
        if (
          !actorCtx ||
          !actorCtx.activeMember ||
          !actorCtx.accountActive ||
          (actorCtx.role !== 'owner' && actorCtx.role !== 'admin')
        ) {
          break;
        }
        let targetEntityIds: string[] | undefined;
        if (flow.legal_entity_id !== null) {
          if (!actorHasEntityAccess(actorCtx, flow.legal_entity_id)) {
            break;
          }
          targetEntityIds = [flow.legal_entity_id];
        } else if (!actorCtx.wholeOrg) {
          if (actorCtx.legalEntityIds.length === 0) break;
          targetEntityIds = actorCtx.legalEntityIds.slice(0, 500);
        }
        const keyPrefix = `sched:${flow.id}:disb:`;
        const { rows: existingRuns } = await sql<{ idempotency_key: string }>`
          SELECT r.idempotency_key
          FROM ludy_kernel.automation_flow_run r
          WHERE r.org_id = ${ctx.orgId}::uuid
            AND r.flow_id = ${flow.id}::uuid
            AND r.idempotency_key LIKE ${`${keyPrefix}%`}
            AND r.started_at >= pg_catalog.now() - interval '90 days'
          ORDER BY r.started_at DESC
          LIMIT 2000`.execute(ctx.trx);
        const excludeRunKeys: string[] = [];
        for (const runRow of existingRuns) {
          if (runRow.idempotency_key.startsWith(keyPrefix)) {
            excludeRunKeys.push(runRow.idempotency_key.slice(keyPrefix.length).toLowerCase());
          }
        }
        const parsedConditions = zFlowConditions.safeParse(flow.conditions);
        const flowConditions: FlowConditions = parsedConditions.success
          ? parsedConditions.data
          : { combinator: 'and', rules: [] };
        const pageSize = flowConditions.rules.length > 0 ? 50 : Math.min(50, effectiveLimit * 5);
        const maxPages = 20;
        let afterLegalEntityId: string | null = null;
        for (let page = 0; page < maxPages && candidates.length < effectiveLimit; page += 1) {
          const curEntityId: string | null = afterLegalEntityId;
          const lookup: Lookup<FlowDisbursementBatchAttentionCandidateShape[]> =
            await ctx.query<FlowDisbursementBatchAttentionCandidateShape[]>(
              'finance.flow.disbursement_batch_attention_eval',
              {
                ...(flow.legal_entity_id !== null
                  ? { legalEntityId: flow.legal_entity_id }
                  : targetEntityIds
                    ? { legalEntityIds: targetEntityIds }
                    : {}),
                limit: pageSize,
                excludeRunKeys,
                ...(curEntityId ? { afterLegalEntityId: curEntityId } : {}),
              },
            );
          if (lookup.status !== 'ok') {
            break;
          }
          const batchRows: FlowDisbursementBatchAttentionCandidateShape[] = lookup.value;
          if (batchRows.length === 0) break;

          for (const row of batchRows) {
            if (candidates.length >= effectiveLimit) break;
            if (!row.hasData || !row.runKey) {
              continue;
            }
            // Evaluate flow conditions per active, non-excluded status bucket in priority order
            // so a rejected higher-priority bucket never masks a lower-priority match
            // and CONDITIONS_NOT_MET never burns dedup keys (#14219, #14500).
            const candidateEntries: readonly FlowDisbursementBatchAttentionEntryShape[] =
              row.matchingEntries && row.matchingEntries.length > 0
                ? row.matchingEntries
                : [
                    {
                      period: row.period,
                      bucket: row.bucket,
                      bucketBatchCount: row.bucketBatchCount,
                      bucketTotalVnd: row.bucketTotalVnd,
                      attentionTotalCount: row.attentionTotalCount,
                      attentionTotalVnd: row.attentionTotalVnd,
                      ambiguousCount: row.ambiguousCount,
                      ambiguousTotalVnd: row.ambiguousTotalVnd,
                      failedCount: row.failedCount,
                      failedTotalVnd: row.failedTotalVnd,
                      partialCount: row.partialCount,
                      partialTotalVnd: row.partialTotalVnd,
                      stuckQueuedCount: row.stuckQueuedCount,
                      stuckSubmittingCount: row.stuckSubmittingCount,
                      stuckTotalCount: row.stuckTotalCount,
                      stuckTotalVnd: row.stuckTotalVnd,
                      maxHoursWaiting: row.maxHoursWaiting,
                      oldestBatchDate: row.oldestBatchDate,
                      runKey: row.runKey,
                    },
                  ];
            for (const entry of candidateEntries) {
              const triggerMap = new Map<string, unknown>([
                ['disbursementBatch.legalEntityId', row.legalEntityId],
                ['disbursementBatch.asOfDate', row.asOfDate],
                ['disbursementBatch.period', entry.period],
                ['disbursementBatch.bucket', entry.bucket],
                [
                  'disbursementBatch.bucketLabel',
                  flowDisbursementBatchAttentionBucketLabel(entry.bucket, 'vi'),
                ],
                ['disbursementBatch.bucketBatchCount', entry.bucketBatchCount],
                ['disbursementBatch.bucketTotalVnd', entry.bucketTotalVnd],
                ['disbursementBatch.attentionTotalCount', entry.attentionTotalCount],
                ['disbursementBatch.attentionTotalVnd', entry.attentionTotalVnd],
                ['disbursementBatch.ambiguousCount', entry.ambiguousCount],
                ['disbursementBatch.ambiguousTotalVnd', entry.ambiguousTotalVnd],
                ['disbursementBatch.failedCount', entry.failedCount],
                ['disbursementBatch.failedTotalVnd', entry.failedTotalVnd],
                ['disbursementBatch.partialCount', entry.partialCount],
                ['disbursementBatch.partialTotalVnd', entry.partialTotalVnd],
                ['disbursementBatch.stuckQueuedCount', entry.stuckQueuedCount],
                ['disbursementBatch.stuckSubmittingCount', entry.stuckSubmittingCount],
                ['disbursementBatch.stuckTotalCount', entry.stuckTotalCount],
                ['disbursementBatch.stuckTotalVnd', entry.stuckTotalVnd],
                ['disbursementBatch.maxHoursWaiting', entry.maxHoursWaiting],
                ['disbursementBatch.oldestBatchDate', entry.oldestBatchDate],
                ['disbursementBatch.needsReview', row.needsReview],
                ['disbursementBatch.hasData', row.hasData],
              ]);
              if (
                !evaluateFlowConditions(
                  flowConditions,
                  triggerMap,
                  FLOW_TRIGGER_SPECS['finance.disbursement_batch.attention_needed'].fields,
                )
              ) {
                continue;
              }
              const bucketRunKey = entry.runKey;
              const idempotencyKey = `${keyPrefix}${bucketRunKey}`;
              if (await alreadyHasRun(idempotencyKey)) continue;
              candidates.push({
                triggerEventId: deterministicFlowUuid(`${ctx.orgId}:${idempotencyKey}`),
                triggerEventType: 'finance.disbursement_batch.attention_needed',
                idempotencyKey,
                rawPayload: {
                  legalEntityId: row.legalEntityId,
                  asOfDate: row.asOfDate,
                  period: entry.period,
                  bucket: entry.bucket,
                },
              });
              break;
            }
          }

          if (batchRows.length < pageSize) break;
          const last: FlowDisbursementBatchAttentionCandidateShape = batchRows[batchRows.length - 1]!;
          afterLegalEntityId = last.legalEntityId;
        }
        break;
      }

      case 'crm.deal.stale': {
        const minStaleDays =
          typeof cfg.minStaleDays === 'number' && Number.isFinite(cfg.minStaleDays) && cfg.minStaleDays >= 1
            ? Math.min(Math.floor(cfg.minStaleDays), 365)
            : 14;
        const cutoff = new Date(now.getTime() - minStaleDays * 86_400_000);
        const keyPrefix = `sched:${flow.id}:stale:`;
        // Key dedupe by stale episode (deal updated_at) + staleDaysBucket (d14 / d30 / d60) per
        // docs/plan/ludy-flows.md §3.2 and skip deals that already have a pending proposal from this
        // flow, filtered in SQL BEFORE LIMIT so unchanged stale deals fire once per bucket without
        // spamming daily or starving deals past #50.
        const { rows: deals } = await sql<{ id: string; updated_at: Date; episode_key: string; bucket: string }>`
          WITH eligible AS (
            SELECT
              d.id,
              d.updated_at,
              pg_catalog.to_char(d.updated_at AT TIME ZONE 'UTC', 'YYYYMMDD"T"HH24MISS') AS episode_key,
              CASE
                WHEN EXTRACT(EPOCH FROM (${now}::timestamptz - d.updated_at)) / 86400 >= 60 THEN 'd60'
                WHEN EXTRACT(EPOCH FROM (${now}::timestamptz - d.updated_at)) / 86400 >= 30 THEN 'd30'
                ELSE 'd14'
              END AS bucket
            FROM ludy_crm.deal d
            WHERE d.org_id = ${ctx.orgId}::uuid
              AND d.closed_at IS NULL
              AND d.updated_at <= ${cutoff}
          )
          SELECT e.id, e.updated_at, e.episode_key, e.bucket
          FROM eligible e
          WHERE NOT EXISTS (
            SELECT 1 FROM ludy_kernel.automation_flow_run r
            WHERE r.org_id = ${ctx.orgId}::uuid
              AND r.flow_id = ${flow.id}::uuid
              AND r.idempotency_key = ${keyPrefix} || e.id::text || ':' || e.episode_key || ':' || e.bucket
          )
          AND NOT EXISTS (
            SELECT 1
            FROM ludy_kernel.proposal p
            LEFT JOIN ludy_kernel.automation_flow_run pr
              ON pr.org_id = p.org_id AND pr.id = p.source_flow_run_id
            WHERE p.org_id = ${ctx.orgId}::uuid
              AND p.source_flow_id = ${flow.id}::uuid
              AND p.status = 'pending'
              AND (
                p.payload ->> 'dealId' = e.id::text
                OR pr.idempotency_key LIKE ${keyPrefix} || e.id::text || ':%'
              )
          )
          ORDER BY e.updated_at ASC, e.id ASC
          LIMIT ${effectiveLimit}`.execute(ctx.trx);
        for (const deal of deals) {
          const staleDays = Math.max(
            minStaleDays,
            Math.floor((now.getTime() - new Date(deal.updated_at).getTime()) / 86_400_000),
          );
          const idempotencyKey = `${keyPrefix}${deal.id}:${deal.episode_key}:${deal.bucket}`;
          candidates.push({
            triggerEventId: deterministicFlowUuid(`${ctx.orgId}:${idempotencyKey}`),
            triggerEventType: 'crm.deal.stale',
            idempotencyKey,
            rawPayload: { dealId: deal.id, staleDays },
          });
        }
        break;
      }

      case 'sign.envelope.expiring_soon': {
        // eSign envelopes are org-scoped (no legal_entity_id column); fail closed for entity-scoped
        // flows or branch-scoped acting users (matching sign.installment.due and sign_ops_pulse).
        if (flow.legal_entity_id !== null) {
          break;
        }
        const actingUserId = flow.enabled_by ?? flow.created_by;
        if (!actingUserId) {
          break;
        }
        const actorCtx = await loadAutomationActorContext(ctx, actingUserId);
        if (!actorCtx || !actorCtx.activeMember || !actorCtx.accountActive || !actorCtx.wholeOrg) {
          break;
        }
        const withinDays =
          typeof cfg.withinDays === 'number' && Number.isFinite(cfg.withinDays) && cfg.withinDays >= 1
            ? Math.min(Math.floor(cfg.withinDays), 30)
            : 3;
        const horizon = new Date(now.getTime() + withinDays * 86_400_000);
        const keyPrefix = `sched:${flow.id}:expiring:`;
        // Key dedupe by expiry date + daysLeftBucket (d3 / d1) per docs/plan/ludy-flows.md §3.2 so
        // an expiring envelope fires once per urgency bucket instead of repeating daily.
        // Strictly exclude HR contracts, meeting minutes, and private retained envelopes.
        const { rows: envelopes } = await sql<{ id: string; expires_at: Date; exp_key: string; bucket: string }>`
          WITH eligible AS (
            SELECT
              e.id,
              e.expires_at,
              pg_catalog.to_char(e.expires_at AT TIME ZONE 'UTC', 'YYYYMMDD') AS exp_key,
              CASE
                WHEN EXTRACT(EPOCH FROM (e.expires_at - ${now}::timestamptz)) / 86400 <= 1 THEN 'd1'
                ELSE 'd3'
              END AS bucket
            FROM ludy_sign.envelope e
            WHERE e.org_id = ${ctx.orgId}::uuid
              AND ludy_kernel.org_app_on(e.org_id, 'sign')
              AND e.status IN ('sent', 'in_progress')
              AND e.expires_at IS NOT NULL
              AND e.expires_at > ${now}
              AND e.expires_at <= ${horizon}
              AND e.source_kind NOT IN ('hr_contract', 'meeting_minutes')
              AND e.retained_org_visible IS DISTINCT FROM false
          )
          SELECT e.id, e.expires_at, e.exp_key, e.bucket
          FROM eligible e
          WHERE NOT EXISTS (
            SELECT 1 FROM ludy_kernel.automation_flow_run r
            WHERE r.org_id = ${ctx.orgId}::uuid
              AND r.flow_id = ${flow.id}::uuid
              AND r.idempotency_key = ${keyPrefix} || e.id::text || ':' || e.exp_key || ':' || e.bucket
          )
          ORDER BY e.expires_at ASC, e.id ASC
          LIMIT ${effectiveLimit}`.execute(ctx.trx);
        for (const env of envelopes) {
          const daysUntilExpiry = Math.max(
            0,
            Math.ceil((new Date(env.expires_at).getTime() - now.getTime()) / 86_400_000),
          );
          const idempotencyKey = `${keyPrefix}${env.id}:${env.exp_key}:${env.bucket}`;
          candidates.push({
            triggerEventId: deterministicFlowUuid(`${ctx.orgId}:${idempotencyKey}`),
            triggerEventType: 'sign.envelope.expiring_soon',
            idempotencyKey,
            rawPayload: { envelopeId: env.id, daysUntilExpiry },
          });
        }
        break;
      }

      case 'sign.envelope.attention_needed': {
        // eSign envelopes are org-scoped (no legal_entity_id column); fail closed for entity-scoped
        // flows or branch-scoped acting users (matching sign.envelope.expiring_soon and sign_ops_pulse).
        if (flow.legal_entity_id !== null) {
          break;
        }
        const actingUserId = flow.enabled_by ?? flow.created_by;
        if (!actingUserId) {
          break;
        }
        const actorCtx = await loadAutomationActorContext(ctx, actingUserId);
        if (
          !actorCtx ||
          !actorCtx.activeMember ||
          !actorCtx.accountActive ||
          !actorCtx.wholeOrg ||
          (actorCtx.role !== 'owner' && actorCtx.role !== 'admin')
        ) {
          break;
        }
        const { rows: appRows } = await sql<{ enabled: boolean }>`
          SELECT ludy_kernel.org_app_on(${ctx.orgId}::uuid, 'sign') AS enabled`.execute(ctx.trx);
        if (!appRows[0]?.enabled) {
          break;
        }
        const parsedConditions = zFlowConditions.safeParse(flow.conditions);
        const flowConditions: FlowConditions = parsedConditions.success
          ? parsedConditions.data
          : { combinator: 'and', rules: [] };
        const allowedReasons = resolveSignAttentionAllowedReasons(flowConditions, flow.template_key);
        if (allowedReasons.length === 0) {
          break;
        }
        const lookbackDays =
          typeof cfg.lookbackDays === 'number' && Number.isFinite(cfg.lookbackDays) && cfg.lookbackDays >= 1
            ? Math.min(Math.floor(cfg.lookbackDays), 90)
            : 14;
        const cutoff = new Date(now.getTime() - lookbackDays * 86_400_000);
        const stuckCutoff = new Date(now.getTime() - SIGN_STUCK_VIEWED_MS);
        const keyPrefix = `sched:${flow.id}:attn:`;
        // Dedupe by (envelopeId, reason, day/revision bucket). For change_request_open, key by
        // MAX(created_at) across ALL change requests (any status) at millisecond precision so
        // resolving the newest request never moves the key backwards, same-day follow-up requests
        // fire once, and unrelated envelope.version bumps never re-fire. For stuck_viewed, reuse
        // SIGN_STUCK_VIEWED_HOURS (48h) and key by MIN(viewed_at) UTC day bucket matching pulse.ts.
        // Strictly exclude HR contracts, meeting minutes, private retained envelopes, and all
        // untrusted counterparty comment/clause text.
        // Keyset-paginate and evaluate flow.conditions BEFORE emitting candidates so sub-threshold
        // rows (e.g. stuck_viewed at 48h when envelope.daysSinceEvent >= 3) never fill the query
        // limit or record a CONDITIONS_NOT_MET dedup run key (#14178).
        const pageSize = 100;
        const maxPages = 20;
        type SignAttentionRow = {
          id: string;
          reason: SignAttentionReason;
          source_kind: string;
          open_cr_count: number;
          event_at: Date;
          event_at_cursor: string;
          bucket: string;
        };
        let afterCursor: { eventAtCursor: string; id: string; reason: string } | null = null;
        for (let page = 0; page < maxPages && candidates.length < effectiveLimit; page += 1) {
          const pageCursor: { eventAtCursor: string; id: string; reason: string } | null = afterCursor;
          const attentionResult: { rows: SignAttentionRow[] } = await sql<SignAttentionRow>`
            WITH eligible AS (
              SELECT
                e.id,
                'declined'::text AS reason,
                e.source_kind,
                0::int AS open_cr_count,
                COALESCE(e.declined_at, e.updated_at) AS event_at,
                pg_catalog.to_char(COALESCE(e.declined_at, e.updated_at) AT TIME ZONE 'UTC', 'YYYYMMDD') AS bucket
              FROM ludy_sign.envelope e
              WHERE e.org_id = ${ctx.orgId}::uuid
                AND e.status = 'declined'
                AND e.decline_acknowledged_at IS NULL
                AND COALESCE(e.declined_at, e.updated_at) >= ${cutoff}::timestamptz
                AND e.source_kind NOT IN ('hr_contract', 'meeting_minutes')
                AND e.retained_org_visible IS DISTINCT FROM false
              UNION ALL
              SELECT
                e.id,
                'change_request_open'::text AS reason,
                e.source_kind,
                cr.cnt AS open_cr_count,
                cr.latest_created_at AS event_at,
                pg_catalog.to_char(cr.latest_created_at AT TIME ZONE 'UTC', 'YYYYMMDDHH24MISSMS') AS bucket
              FROM (
                SELECT
                  ecr.org_id,
                  ecr.envelope_id,
                  pg_catalog.count(*) FILTER (WHERE ecr.status = 'open')::int AS cnt,
                  pg_catalog.max(ecr.created_at) AS latest_created_at
                FROM ludy_sign.envelope_change_request ecr
                WHERE ecr.org_id = ${ctx.orgId}::uuid
                GROUP BY ecr.org_id, ecr.envelope_id
                HAVING pg_catalog.count(*) FILTER (WHERE ecr.status = 'open') > 0
              ) cr
              JOIN ludy_sign.envelope e
                ON e.org_id = cr.org_id AND e.id = cr.envelope_id
              WHERE e.org_id = ${ctx.orgId}::uuid
                AND e.status IN ('sent', 'in_progress')
                AND e.source_kind NOT IN ('hr_contract', 'meeting_minutes')
                AND e.retained_org_visible IS DISTINCT FROM false
              UNION ALL
              SELECT
                e.id,
                'stuck_viewed'::text AS reason,
                e.source_kind,
                0::int AS open_cr_count,
                sv.oldest_viewed_at AS event_at,
                pg_catalog.to_char(sv.oldest_viewed_at AT TIME ZONE 'UTC', 'YYYYMMDD') AS bucket
              FROM (
                SELECT
                  st.org_id,
                  st.envelope_id,
                  pg_catalog.min(st.viewed_at) AS oldest_viewed_at
                FROM ludy_sign.signer st
                WHERE st.org_id = ${ctx.orgId}::uuid
                  AND st.signer_role != 'cc'
                  AND st.status = 'viewed'
                  AND st.viewed_at IS NOT NULL
                  AND st.viewed_at <= ${stuckCutoff}::timestamptz
                GROUP BY st.org_id, st.envelope_id
              ) sv
              JOIN ludy_sign.envelope e
                ON e.org_id = sv.org_id AND e.id = sv.envelope_id
              WHERE e.org_id = ${ctx.orgId}::uuid
                AND e.status IN ('sent', 'in_progress')
                AND e.source_kind NOT IN ('hr_contract', 'meeting_minutes')
                AND e.retained_org_visible IS DISTINCT FROM false
            )
            SELECT
              el.id,
              el.reason,
              el.source_kind,
              el.open_cr_count,
              el.event_at,
              el.event_at::text AS event_at_cursor,
              el.bucket
            FROM eligible el
            WHERE el.reason = ANY(${sql.val(allowedReasons)}::text[])
              AND NOT EXISTS (
                SELECT 1 FROM ludy_kernel.automation_flow_run r
                WHERE r.org_id = ${ctx.orgId}::uuid
                  AND r.flow_id = ${flow.id}::uuid
                  AND r.idempotency_key = ${keyPrefix} || el.id::text || ':' || el.reason || ':' || el.bucket
              )
              ${
                pageCursor !== null
                  ? sql`AND (
                      el.event_at < ${pageCursor.eventAtCursor}::timestamptz
                      OR (el.event_at = ${pageCursor.eventAtCursor}::timestamptz AND el.id > ${pageCursor.id}::uuid)
                      OR (el.event_at = ${pageCursor.eventAtCursor}::timestamptz AND el.id = ${pageCursor.id}::uuid AND el.reason > ${pageCursor.reason}::text)
                    )`
                  : sql``
              }
            ORDER BY el.event_at DESC, el.id ASC, el.reason ASC
            LIMIT ${pageSize}`.execute(ctx.trx);
          const attentionRows: SignAttentionRow[] = attentionResult.rows;
          if (attentionRows.length === 0) break;

          for (const row of attentionRows) {
            if (candidates.length >= effectiveLimit) break;
            const daysSinceEvent = Math.max(
              0,
              Math.floor((now.getTime() - new Date(row.event_at).getTime()) / 86_400_000),
            );
            const openChangeRequestCount = Number(row.open_cr_count);
            const triggerMap = new Map<string, unknown>([
              ['envelope.id', row.id],
              ['envelope.reason', row.reason],
              ['envelope.sourceKind', row.source_kind],
              ['envelope.confidential', false],
              ['envelope.openChangeRequestCount', openChangeRequestCount],
              ['envelope.daysSinceEvent', daysSinceEvent],
              ['envelope.bucket', row.bucket],
            ]);
            if (
              !evaluateFlowConditions(
                flowConditions,
                triggerMap,
                FLOW_TRIGGER_SPECS['sign.envelope.attention_needed'].fields,
              )
            ) {
              continue;
            }
            const idempotencyKey = `${keyPrefix}${row.id}:${row.reason}:${row.bucket}`;
            candidates.push({
              triggerEventId: deterministicFlowUuid(`${ctx.orgId}:${idempotencyKey}`),
              triggerEventType: 'sign.envelope.attention_needed',
              idempotencyKey,
              rawPayload: {
                envelopeId: row.id,
                reason: row.reason,
                openChangeRequestCount,
                daysSinceEvent,
                bucket: row.bucket,
              },
            });
          }

          if (attentionRows.length < pageSize) break;
          const last: SignAttentionRow = attentionRows[attentionRows.length - 1]!;
          afterCursor = {
            eventAtCursor: last.event_at_cursor,
            id: last.id,
            reason: last.reason,
          };
        }
        break;
      }

      case 'sign.seal_cert.expiring_soon': {
        // org_seal_config is org-scoped (UNIQUE (org_id)); fail closed for entity-scoped flows
        // or non-whole-org / non-admin acting users.
        if (flow.legal_entity_id !== null) {
          break;
        }
        if (!ctx.installed('sign')) {
          break;
        }
        const { rows: appRows } = await sql<{ enabled: boolean }>`
          SELECT ludy_kernel.org_app_on(${ctx.orgId}::uuid, 'sign') AS enabled`.execute(ctx.trx);
        if (appRows[0]?.enabled !== true) {
          break;
        }
        const actingUserId = flow.enabled_by ?? flow.created_by;
        if (!actingUserId) {
          break;
        }
        const actorCtx = await loadAutomationActorContext(ctx, actingUserId);
        if (
          !actorCtx ||
          !actorCtx.activeMember ||
          !actorCtx.accountActive ||
          !actorCtx.wholeOrg ||
          (actorCtx.role !== 'owner' && actorCtx.role !== 'admin')
        ) {
          break;
        }
        const keyPrefix = `sched:${flow.id}:sealcert:`;
        const { rows: existingRuns } = await sql<{ idempotency_key: string }>`
          SELECT r.idempotency_key
          FROM ludy_kernel.automation_flow_run r
          WHERE r.org_id = ${ctx.orgId}::uuid
            AND r.flow_id = ${flow.id}::uuid
            AND r.idempotency_key LIKE ${`${keyPrefix}%`}
            AND r.started_at >= pg_catalog.now() - interval '90 days'
          ORDER BY r.started_at DESC
          LIMIT 2000`.execute(ctx.trx);
        const excludeRunKeys: string[] = [];
        for (const runRow of existingRuns) {
          if (runRow.idempotency_key.startsWith(keyPrefix)) {
            excludeRunKeys.push(runRow.idempotency_key.slice(keyPrefix.length).toLowerCase());
          }
        }
        const lookup = await ctx.query<FlowSealCertExpiringCandidateShape | null>(
          'sign.flow.seal_cert_expiring_eval',
          { excludeRunKeys },
        );
        if (lookup.status !== 'ok') {
          break;
        }
        const row = lookup.value;
        if (!row || !row.hasData || !row.runKey) {
          break;
        }
        const triggerMap = new Map<string, unknown>([
          ['sealCert.asOfDate', row.asOfDate],
          ['sealCert.period', row.period],
          ['sealCert.mode', row.mode],
          ['sealCert.expiryStatus', row.expiryStatus],
          ['sealCert.daysUntilExpiry', row.daysUntilExpiry],
          ['sealCert.bucket', row.bucket],
          ['sealCert.bucketLabel', flowSealCertExpiryBucketLabel(row.bucket, 'vi')],
          ['sealCert.expiredCount', row.expiredCount],
          ['sealCert.expiringSoonCount', row.expiringSoonCount],
          ['sealCert.sevenDayCount', row.sevenDayCount],
          ['sealCert.fourteenDayCount', row.fourteenDayCount],
          ['sealCert.thirtyDayCount', row.thirtyDayCount],
          ['sealCert.needsReview', row.needsReview],
          ['sealCert.hasData', row.hasData],
        ]);
        const parsedConditions = zFlowConditions.safeParse(flow.conditions);
        const flowConditions: FlowConditions = parsedConditions.success
          ? parsedConditions.data
          : { combinator: 'and', rules: [] };
        if (
          !evaluateFlowConditions(
            flowConditions,
            triggerMap,
            FLOW_TRIGGER_SPECS['sign.seal_cert.expiring_soon'].fields,
          )
        ) {
          break;
        }
        const idempotencyKey = `${keyPrefix}${row.runKey}`;
        if (await alreadyHasRun(idempotencyKey)) {
          break;
        }
        candidates.push({
          triggerEventId: deterministicFlowUuid(`${ctx.orgId}:${idempotencyKey}`),
          triggerEventType: 'sign.seal_cert.expiring_soon',
          idempotencyKey,
          rawPayload: {
            period: row.period,
            bucket: row.bucket,
          },
        });
        break;
      }

      case 'sign.scheduled_send.missed': {
        // Org-wide scheduled send aggregate check; fail closed for entity-scoped flows
        // or non-whole-org / non-admin acting users.
        if (flow.legal_entity_id !== null) {
          break;
        }
        if (!ctx.installed('sign')) {
          break;
        }
        const { rows: appRows } = await sql<{ enabled: boolean }>`
          SELECT ludy_kernel.org_app_on(${ctx.orgId}::uuid, 'sign') AS enabled`.execute(ctx.trx);
        if (appRows[0]?.enabled !== true) {
          break;
        }
        const actingUserId = flow.enabled_by ?? flow.created_by;
        if (!actingUserId) {
          break;
        }
        const actorCtx = await loadAutomationActorContext(ctx, actingUserId);
        if (
          !actorCtx ||
          !actorCtx.activeMember ||
          !actorCtx.accountActive ||
          !actorCtx.wholeOrg ||
          (actorCtx.role !== 'owner' && actorCtx.role !== 'admin')
        ) {
          break;
        }
        const keyPrefix = `sched:${flow.id}:schedsend:`;
        const { rows: existingRuns } = await sql<{ idempotency_key: string }>`
          SELECT r.idempotency_key
          FROM ludy_kernel.automation_flow_run r
          WHERE r.org_id = ${ctx.orgId}::uuid
            AND r.flow_id = ${flow.id}::uuid
            AND r.idempotency_key LIKE ${`${keyPrefix}%`}
            AND r.started_at >= pg_catalog.now() - interval '90 days'
          ORDER BY r.started_at DESC
          LIMIT 2000`.execute(ctx.trx);
        const excludeRunKeys: string[] = [];
        for (const runRow of existingRuns) {
          if (runRow.idempotency_key.startsWith(keyPrefix)) {
            excludeRunKeys.push(runRow.idempotency_key.slice(keyPrefix.length).toLowerCase());
          }
        }
        const lookup = await ctx.query<FlowScheduledSendMissedCandidateShape | null>(
          'sign.flow.scheduled_send_missed_eval',
          { excludeRunKeys },
        );
        if (lookup.status !== 'ok') {
          break;
        }
        const row = lookup.value;
        if (!row || !row.hasData || !row.runKey) {
          break;
        }
        // Evaluate flow conditions per active, non-excluded bucket in priority order
        // so a rejected higher-priority bucket never masks a lower-priority match
        // (e.g. failed_recent while a d7_plus draft exists) and CONDITIONS_NOT_MET
        // never burns dedup keys (#14447).
        const candidateEntries: readonly FlowScheduledSendMissedEntryShape[] =
          row.matchingEntries && row.matchingEntries.length > 0
            ? row.matchingEntries
            : [
                {
                  asOfDate: row.asOfDate,
                  period: row.period,
                  bucket: row.bucket,
                  totalAffectedCount: row.totalAffectedCount,
                  missedCount: row.missedCount,
                  stuckOverdueCount: row.stuckOverdueCount,
                  missedFailedCount: row.missedFailedCount,
                  failedOtherCount: row.failedOtherCount,
                  oldestAgeHours: row.oldestAgeHours,
                  lt24hCount: row.lt24hCount,
                  h24_72Count: row.h24_72Count,
                  d3_7Count: row.d3_7Count,
                  d7PlusCount: row.d7PlusCount,
                  truncated: row.truncated,
                  needsReview: row.needsReview,
                  runKey: row.runKey,
                },
              ];
        const parsedConditions = zFlowConditions.safeParse(flow.conditions);
        const flowConditions: FlowConditions = parsedConditions.success
          ? parsedConditions.data
          : { combinator: 'and', rules: [] };
        for (const entry of candidateEntries) {
          const triggerMap = new Map<string, unknown>([
            ['scheduledSend.asOfDate', entry.asOfDate],
            ['scheduledSend.period', entry.period],
            ['scheduledSend.bucket', entry.bucket],
            ['scheduledSend.bucketLabel', flowScheduledSendMissedBucketLabel(entry.bucket, 'vi')],
            ['scheduledSend.totalAffectedCount', entry.totalAffectedCount],
            ['scheduledSend.missedCount', entry.missedCount],
            ['scheduledSend.stuckOverdueCount', entry.stuckOverdueCount],
            ['scheduledSend.missedFailedCount', entry.missedFailedCount],
            ['scheduledSend.failedOtherCount', entry.failedOtherCount],
            ['scheduledSend.oldestAgeHours', entry.oldestAgeHours],
            ['scheduledSend.lt24hCount', entry.lt24hCount],
            ['scheduledSend.h24_72Count', entry.h24_72Count],
            ['scheduledSend.d3_7Count', entry.d3_7Count],
            ['scheduledSend.d7PlusCount', entry.d7PlusCount],
            ['scheduledSend.truncated', entry.truncated],
            ['scheduledSend.needsReview', entry.needsReview],
            ['scheduledSend.hasData', row.hasData],
          ]);
          if (
            !evaluateFlowConditions(
              flowConditions,
              triggerMap,
              FLOW_TRIGGER_SPECS['sign.scheduled_send.missed'].fields,
            )
          ) {
            continue;
          }
          const idempotencyKey = `${keyPrefix}${entry.runKey}`;
          if (await alreadyHasRun(idempotencyKey)) {
            continue;
          }
          candidates.push({
            triggerEventId: deterministicFlowUuid(`${ctx.orgId}:${idempotencyKey}`),
            triggerEventType: 'sign.scheduled_send.missed',
            idempotencyKey,
            rawPayload: {
              period: entry.period,
              bucket: entry.bucket,
            },
          });
          break;
        }
        break;
      }

      case 'hr.probation.ending_soon':
      case 'hr.contract.expiring_soon': {
        const isProbation = triggerEvent === 'hr.probation.ending_soon';
        const defaultHorizon = isProbation ? 60 : 30;
        const horizonDays =
          typeof cfg.horizonDays === 'number' && Number.isFinite(cfg.horizonDays) && cfg.horizonDays >= 0
            ? Math.min(Math.floor(cfg.horizonDays), 180)
            : defaultHorizon;
        const compactUuid = (id: string) => id.replaceAll('-', '').toLowerCase();
        const keyPrefix = isProbation ? `sched:${flow.id}:prob:` : `sched:${flow.id}:ctr:`;
        const { rows: existingRuns } = await sql<{ idempotency_key: string }>`
          SELECT r.idempotency_key
          FROM ludy_kernel.automation_flow_run r
          WHERE r.org_id = ${ctx.orgId}::uuid
            AND r.flow_id = ${flow.id}::uuid
            AND r.idempotency_key LIKE ${`${keyPrefix}%`}
          ORDER BY r.started_at DESC
          LIMIT 500`.execute(ctx.trx);
        const excludeRunKeys: string[] = [];
        for (const runRow of existingRuns) {
          if (runRow.idempotency_key.startsWith(keyPrefix)) {
            excludeRunKeys.push(runRow.idempotency_key.slice(keyPrefix.length).toLowerCase());
          }
        }
        const excludeSet = new Set(excludeRunKeys);
        // Keyset-paginate past any dispatched runs older than the newest 500 fast-path keys
        // so large backlogs of overdue employees can never starve newer eligible candidates.
        const pageSize = 100;
        const maxPages = 20;
        let afterDueDate: string | null = null;
        let afterEmployeeId: string | null = null;
        for (let page = 0; page < maxPages && candidates.length < effectiveLimit; page += 1) {
          const snapshotResult: { rows: HrLifecycleSnapshotRow[] } = await sql<HrLifecycleSnapshotRow>`
            SELECT
              employee_id,
              employment_id,
              legal_entity_id,
              effective_from,
              due_date,
              days_left,
              contract_type,
              term_months,
              fixed_term_sequence,
              consecutive_fixed_term_count,
              latest_probation_decision,
              art20_cap_reached
            FROM ludy_hr.flow_lifecycle_candidates_snapshot(
              ${isProbation ? 'probation' : 'contract'}::text,
              ${clock.date}::date,
              ${flow.legal_entity_id}::uuid,
              ${horizonDays}::integer,
              ${pageSize}::integer,
              NULL::uuid,
              ${excludeRunKeys.length > 0 ? sql.val(excludeRunKeys) : null}::text[],
              ${afterDueDate}::date,
              ${afterEmployeeId}::uuid
            )`.execute(ctx.trx);
          const lifecycleRows = snapshotResult.rows;
          if (lifecycleRows.length === 0) break;

          const pageEntries = lifecycleRows.map((row) => {
            const dueDate = normalizeSqlDateIso(row.due_date);
            const daysLeft = Number(row.days_left);
            const bucket = isProbation
              ? probationDaysLeftBucketOf(daysLeft)
              : contractDaysLeftBucketOf(daysLeft);
            const idempotencyKey = `${keyPrefix}${compactUuid(row.employee_id)}:${dueDate.replaceAll('-', '')}:${bucket}`;
            return { row, dueDate, daysLeft, bucket, idempotencyKey };
          });

          const checkKeys = pageEntries
            .map((e) => e.idempotencyKey)
            .filter((k) => !excludeSet.has(k.slice(keyPrefix.length).toLowerCase()));
          const existingOnPage = new Set<string>();
          if (checkKeys.length > 0) {
            const { rows: foundRuns } = await sql<{ idempotency_key: string }>`
              SELECT r.idempotency_key
              FROM ludy_kernel.automation_flow_run r
              WHERE r.org_id = ${ctx.orgId}::uuid
                AND r.flow_id = ${flow.id}::uuid
                AND r.idempotency_key = ANY(${sql.val(checkKeys)}::text[])`.execute(ctx.trx);
            for (const f of foundRuns) existingOnPage.add(f.idempotency_key);
          }

          for (const entry of pageEntries) {
            if (candidates.length >= effectiveLimit) break;
            if (
              excludeSet.has(entry.idempotencyKey.slice(keyPrefix.length).toLowerCase()) ||
              existingOnPage.has(entry.idempotencyKey)
            ) {
              continue;
            }
            const { row, dueDate, daysLeft, bucket, idempotencyKey } = entry;
            candidates.push({
              triggerEventId: deterministicFlowUuid(`${ctx.orgId}:${idempotencyKey}`),
              triggerEventType: triggerEvent,
              idempotencyKey,
              rawPayload: isProbation
                ? {
                    employeeId: row.employee_id,
                    employmentId: row.employment_id,
                    legalEntityId: row.legal_entity_id,
                    dueDate,
                    daysLeft,
                    daysLeftBucket: bucket,
                  }
                : {
                    employeeId: row.employee_id,
                    employmentId: row.employment_id,
                    legalEntityId: row.legal_entity_id,
                    dueDate,
                    daysLeft,
                    daysLeftBucket: bucket,
                    fixedTermSequence: row.fixed_term_sequence,
                    consecutiveFixedTermCount: Number(row.consecutive_fixed_term_count),
                    art20CapReached: row.art20_cap_reached === true,
                  },
            });
          }

          if (lifecycleRows.length < pageSize) break;
          const last = lifecycleRows[lifecycleRows.length - 1]!;
          afterDueDate = normalizeSqlDateIso(last.due_date);
          afterEmployeeId = last.employee_id;
        }
        break;
      }

      case 'hr.journey.overdue': {
        if (!ctx.installed('hr')) break;
        const { rows: appRows } = await sql<{ enabled: boolean }>`
          SELECT ludy_kernel.org_app_on(${ctx.orgId}::uuid, 'hr') AS enabled`.execute(ctx.trx);
        if (appRows[0]?.enabled !== true) break;
        const actingUserId = flow.enabled_by ?? flow.created_by;
        if (!actingUserId) break;
        const actorCtx = await loadAutomationActorContext(ctx, actingUserId);
        if (
          !actorCtx ||
          !actorCtx.activeMember ||
          !actorCtx.accountActive ||
          (actorCtx.role !== 'owner' && actorCtx.role !== 'admin')
        ) {
          break;
        }
        if (flow.legal_entity_id !== null && !actorHasEntityAccess(actorCtx, flow.legal_entity_id)) {
          break;
        }
        if (flow.legal_entity_id === null && !actorCtx.wholeOrg && actorCtx.legalEntityIds.length === 0) {
          break;
        }
        const minDaysOverdue =
          typeof cfg.minDaysOverdue === 'number' &&
          Number.isFinite(cfg.minDaysOverdue) &&
          cfg.minDaysOverdue >= 1
            ? Math.min(Math.floor(cfg.minDaysOverdue), 89)
            : 1;
        const journeyKind =
          cfg.journeyKind === 'onboarding' || cfg.journeyKind === 'exit'
            ? cfg.journeyKind
            : null;
        const compactUuid = (id: string) => id.replaceAll('-', '').toLowerCase();
        const keyPrefix = `sched:${flow.id}:jrn:`;
        const { rows: existingRuns } = await sql<{ idempotency_key: string }>`
          SELECT r.idempotency_key
          FROM ludy_kernel.automation_flow_run r
          WHERE r.org_id = ${ctx.orgId}::uuid
            AND r.flow_id = ${flow.id}::uuid
            AND r.idempotency_key LIKE ${`${keyPrefix}%`}
          ORDER BY r.started_at DESC
          LIMIT 2000`.execute(ctx.trx);
        const excludeRunKeys: string[] = [];
        for (const runRow of existingRuns) {
          if (runRow.idempotency_key.startsWith(keyPrefix)) {
            excludeRunKeys.push(runRow.idempotency_key.slice(keyPrefix.length).toLowerCase());
          }
        }
        const parsedConditions = zFlowConditions.safeParse(flow.conditions);
        const flowConditions: FlowConditions = parsedConditions.success
          ? parsedConditions.data
          : { combinator: 'and', rules: [] };
        const excludeSet = new Set(excludeRunKeys);
        const pageSize = 100;
        const maxPages = 20;
        let afterDueOn: string | null = null;
        let afterItemId: string | null = null;
        for (let page = 0; page < maxPages && candidates.length < effectiveLimit; page += 1) {
          const journeyLookup = await ctx.query<
            HrFlowOverdueJourneyCandidate[]
          >('hr.flow.overdue_journey_candidates_eval', {
            asOfDate: clock.date,
            legalEntityId: flow.legal_entity_id,
            minDaysOverdue,
            journeyKind,
            limit: pageSize,
            excludeRunKeys,
            afterDueOn,
            afterItemId,
          });
          if (journeyLookup.status !== 'ok') break;
          const journeyRows: HrFlowOverdueJourneyCandidate[] = journeyLookup.value;
          if (journeyRows.length === 0) break;

          // Evaluate flow conditions BEFORE emitting candidates so CONDITIONS_NOT_MET runs
          // never suppress later qualifying alerts in the same bucket (matching hr.overtime.cap_warning, #14178).
          const pageEntries = journeyRows
            .filter((row) => actorHasEntityAccess(actorCtx, row.legalEntityId))
            .filter((row) => {
              const triggerMap = new Map<string, unknown>([
                ['journey.journeyItemId', row.journeyItemId],
                ['journey.legalEntityId', row.legalEntityId],
                ['journey.journeyKind', row.journeyKind],
                ['journey.milestone', row.milestone],
                ['journey.ownerRole', row.ownerRole],
                ['journey.daysOverdue', row.daysOverdue],
                ['journey.bucket', row.bucket],
              ]);
              return evaluateFlowConditions(
                flowConditions,
                triggerMap,
                FLOW_TRIGGER_SPECS['hr.journey.overdue'].fields,
              );
            })
            .map((row) => ({
              row,
              idempotencyKey: `${keyPrefix}${compactUuid(row.journeyItemId)}:${row.dueOn.replaceAll('-', '')}:${row.bucket}`,
            }));
          const checkKeys = pageEntries
            .map((e) => e.idempotencyKey)
            .filter((k) => !excludeSet.has(k.slice(keyPrefix.length).toLowerCase()));
          const existingOnPage = new Set<string>();
          if (checkKeys.length > 0) {
            const { rows: foundRuns } = await sql<{ idempotency_key: string }>`
              SELECT r.idempotency_key
              FROM ludy_kernel.automation_flow_run r
              WHERE r.org_id = ${ctx.orgId}::uuid
                AND r.flow_id = ${flow.id}::uuid
                AND r.idempotency_key = ANY(${sql.val(checkKeys)}::text[])`.execute(ctx.trx);
            for (const f of foundRuns) existingOnPage.add(f.idempotency_key);
          }

          for (const entry of pageEntries) {
            if (candidates.length >= effectiveLimit) break;
            if (
              excludeSet.has(entry.idempotencyKey.slice(keyPrefix.length).toLowerCase()) ||
              existingOnPage.has(entry.idempotencyKey)
            ) {
              continue;
            }
            const { row, idempotencyKey } = entry;
            candidates.push({
              triggerEventId: deterministicFlowUuid(`${ctx.orgId}:${idempotencyKey}`),
              triggerEventType: 'hr.journey.overdue',
              idempotencyKey,
              rawPayload: {
                journeyItemId: row.journeyItemId,
                legalEntityId: row.legalEntityId,
                journeyKind: row.journeyKind,
                milestone: row.milestone,
                ownerRole: row.ownerRole,
                dueOn: row.dueOn,
                daysOverdue: row.daysOverdue,
                bucket: row.bucket,
              },
            });
          }

          if (journeyRows.length < pageSize) break;
          const last: HrFlowOverdueJourneyCandidate = journeyRows[journeyRows.length - 1]!;
          afterDueOn = last.dueOn;
          afterItemId = last.journeyItemId;
        }
        break;
      }

      case 'hr.overtime.cap_warning': {
        if (!ctx.installed('hr')) break;
        const { rows: appRows } = await sql<{ enabled: boolean }>`
          SELECT ludy_kernel.org_app_on(${ctx.orgId}::uuid, 'hr') AS enabled`.execute(ctx.trx);
        if (appRows[0]?.enabled !== true) break;
        const actingUserId = flow.enabled_by ?? flow.created_by;
        if (!actingUserId) break;
        const actorCtx = await loadAutomationActorContext(ctx, actingUserId);
        if (
          !actorCtx ||
          !actorCtx.activeMember ||
          !actorCtx.accountActive ||
          (actorCtx.role !== 'owner' && actorCtx.role !== 'admin')
        ) {
          break;
        }
        if (flow.legal_entity_id !== null && !actorHasEntityAccess(actorCtx, flow.legal_entity_id)) {
          break;
        }
        if (flow.legal_entity_id === null && !actorCtx.wholeOrg && actorCtx.legalEntityIds.length === 0) {
          break;
        }
        const warningLookup = await ctx.query<HrFlowOvertimeCapWarning[]>(
          'hr.flow.overtime_cap_warnings_eval',
          {
            asOfDate: clock.date,
            legalEntityId: flow.legal_entity_id,
          },
        );
        if (warningLookup.status !== 'ok') break;
        const warningRows: HrFlowOvertimeCapWarning[] = warningLookup.value;
        if (warningRows.length === 0) break;

        const compactUuid = (id: string) => id.replaceAll('-', '').toLowerCase();
        const keyPrefix = `sched:${flow.id}:otcap:`;
        const parsedConditions = zFlowConditions.safeParse(flow.conditions);
        const flowConditions: FlowConditions = parsedConditions.success
          ? parsedConditions.data
          : { combinator: 'and', rules: [] };
        const entries = warningRows
          .filter((row) => actorHasEntityAccess(actorCtx, row.legalEntityId))
          .filter((row) => {
            const triggerMap = new Map<string, unknown>([
              ['overtime.legalEntityId', row.legalEntityId],
              ['overtime.periodMonth', row.periodMonth],
              ['overtime.annualCapHours', row.annualCapHours],
              ['overtime.nearMonthlyCount', row.nearMonthlyCount],
              ['overtime.overMonthlyCount', row.overMonthlyCount],
              ['overtime.nearAnnualCount', row.nearAnnualCount],
              ['overtime.overAnnualCount', row.overAnnualCount],
              ['overtime.overDaily12hCount', row.overDaily12hCount],
              ['overtime.bucket', row.bucket],
            ]);
            return evaluateFlowConditions(
              flowConditions,
              triggerMap,
              FLOW_TRIGGER_SPECS['hr.overtime.cap_warning'].fields,
            );
          })
          .map((row) => ({
            row,
            idempotencyKey: `${keyPrefix}${compactUuid(row.legalEntityId)}:${row.periodMonth.replace('-', '')}:${row.bucket}`,
          }));
        if (entries.length === 0) break;

        const checkKeys = entries.map((e) => e.idempotencyKey);
        const { rows: foundRuns } = await sql<{ idempotency_key: string }>`
          SELECT r.idempotency_key
          FROM ludy_kernel.automation_flow_run r
          WHERE r.org_id = ${ctx.orgId}::uuid
            AND r.flow_id = ${flow.id}::uuid
            AND r.idempotency_key = ANY(${sql.val(checkKeys)}::text[])`.execute(ctx.trx);
        const existing = new Set(foundRuns.map((f) => f.idempotency_key));

        for (const entry of entries) {
          if (candidates.length >= effectiveLimit) break;
          if (existing.has(entry.idempotencyKey)) continue;
          const { row, idempotencyKey } = entry;
          candidates.push({
            triggerEventId: deterministicFlowUuid(`${ctx.orgId}:${idempotencyKey}`),
            triggerEventType: 'hr.overtime.cap_warning',
            idempotencyKey,
            rawPayload: {
              legalEntityId: row.legalEntityId,
              periodMonth: row.periodMonth,
              annualCapHours: row.annualCapHours,
              nearMonthlyCount: row.nearMonthlyCount,
              overMonthlyCount: row.overMonthlyCount,
              nearAnnualCount: row.nearAnnualCount,
              overAnnualCount: row.overAnnualCount,
              overDaily12hCount: row.overDaily12hCount,
              bucket: row.bucket,
            },
          });
        }
        break;
      }

      case 'hr.shift.staffing_gap': {
        if (!ctx.installed('hr')) break;
        const { rows: appRows } = await sql<{ enabled: boolean }>`
          SELECT ludy_kernel.org_app_on(${ctx.orgId}::uuid, 'hr') AS enabled`.execute(ctx.trx);
        if (appRows[0]?.enabled !== true) break;
        const actingUserId = flow.enabled_by ?? flow.created_by;
        if (!actingUserId) break;
        const actorCtx = await loadAutomationActorContext(ctx, actingUserId);
        if (
          !actorCtx ||
          !actorCtx.activeMember ||
          !actorCtx.accountActive ||
          (actorCtx.role !== 'owner' && actorCtx.role !== 'admin')
        ) {
          break;
        }
        if (flow.legal_entity_id !== null && !actorHasEntityAccess(actorCtx, flow.legal_entity_id)) {
          break;
        }
        if (flow.legal_entity_id === null && !actorCtx.wholeOrg && actorCtx.legalEntityIds.length === 0) {
          break;
        }
        const { dateFrom, dateTo } = shiftStaffingGapWeekWindow(clock.date);
        const gapLookup = await ctx.query<HrFlowShiftStaffingGap[]>(
          'hr.flow.shift_staffing_gaps_eval',
          {
            dateFrom,
            dateTo,
            legalEntityId: flow.legal_entity_id,
          },
        );
        if (gapLookup.status !== 'ok') break;
        const gapRows: HrFlowShiftStaffingGap[] = gapLookup.value;
        if (gapRows.length === 0) break;

        const compactUuid = (id: string) => id.replaceAll('-', '').toLowerCase();
        const keyPrefix = `sched:${flow.id}:shiftgap:`;
        const parsedConditions = zFlowConditions.safeParse(flow.conditions);
        const flowConditions: FlowConditions = parsedConditions.success
          ? parsedConditions.data
          : { combinator: 'and', rules: [] };
        const entries = gapRows
          .filter((row) => actorHasEntityAccess(actorCtx, row.legalEntityId))
          .filter((row) => {
            const triggerMap = new Map<string, unknown>([
              ['staffingGap.legalEntityId', row.legalEntityId],
              ['staffingGap.dateFrom', row.dateFrom],
              ['staffingGap.dateTo', row.dateTo],
              ['staffingGap.criticalCount', row.criticalCount],
              ['staffingGap.warnCount', row.warnCount],
              ['staffingGap.totalGaps', row.totalGaps],
              ['staffingGap.bucket', row.bucket],
            ]);
            return evaluateFlowConditions(
              flowConditions,
              triggerMap,
              FLOW_TRIGGER_SPECS['hr.shift.staffing_gap'].fields,
            );
          })
          .map((row) => ({
            row,
            idempotencyKey: `${keyPrefix}${compactUuid(row.legalEntityId)}:${row.dateFrom.replaceAll('-', '')}:${row.bucket}`,
          }));
        if (entries.length === 0) break;

        const checkKeys = entries.map((e) => e.idempotencyKey);
        const { rows: foundRuns } = await sql<{ idempotency_key: string }>`
          SELECT r.idempotency_key
          FROM ludy_kernel.automation_flow_run r
          WHERE r.org_id = ${ctx.orgId}::uuid
            AND r.flow_id = ${flow.id}::uuid
            AND r.idempotency_key = ANY(${sql.val(checkKeys)}::text[])`.execute(ctx.trx);
        const existing = new Set(foundRuns.map((f) => f.idempotency_key));

        for (const entry of entries) {
          if (candidates.length >= effectiveLimit) break;
          if (existing.has(entry.idempotencyKey)) continue;
          const { row, idempotencyKey } = entry;
          candidates.push({
            triggerEventId: deterministicFlowUuid(`${ctx.orgId}:${idempotencyKey}`),
            triggerEventType: 'hr.shift.staffing_gap',
            idempotencyKey,
            rawPayload: {
              legalEntityId: row.legalEntityId,
              dateFrom: row.dateFrom,
              dateTo: row.dateTo,
              criticalCount: row.criticalCount,
              warnCount: row.warnCount,
              totalGaps: row.totalGaps,
              bucket: row.bucket,
            },
          });
        }
        break;
      }

      case 'hr.leave.carryover_expiring': {
        if (!ctx.installed('hr')) break;
        const { rows: appRows } = await sql<{ enabled: boolean }>`
          SELECT ludy_kernel.org_app_on(${ctx.orgId}::uuid, 'hr') AS enabled`.execute(ctx.trx);
        if (appRows[0]?.enabled !== true) break;
        const actingUserId = flow.enabled_by ?? flow.created_by;
        if (!actingUserId) break;
        const actorCtx = await loadAutomationActorContext(ctx, actingUserId);
        if (
          !actorCtx ||
          !actorCtx.activeMember ||
          !actorCtx.accountActive ||
          (actorCtx.role !== 'owner' && actorCtx.role !== 'admin')
        ) {
          break;
        }
        if (flow.legal_entity_id !== null && !actorHasEntityAccess(actorCtx, flow.legal_entity_id)) {
          break;
        }
        if (flow.legal_entity_id === null && !actorCtx.wholeOrg && actorCtx.legalEntityIds.length === 0) {
          break;
        }
        const horizonDays = resolveLeaveCarryoverHorizonDays(cfg);
        const lookup = await ctx.query<HrFlowLeaveCarryoverExpiring[]>(
          'hr.flow.leave_carryover_expiring_eval',
          {
            asOfDate: clock.date,
            horizonDays,
            legalEntityId: flow.legal_entity_id,
          },
        );
        if (lookup.status !== 'ok') break;
        const rows = lookup.value;
        if (rows.length === 0) break;

        const compactUuid = (id: string) => id.replaceAll('-', '').toLowerCase();
        const keyPrefix = `sched:${flow.id}:carryover:`;
        const parsedConditions = zFlowConditions.safeParse(flow.conditions);
        const flowConditions: FlowConditions = parsedConditions.success
          ? parsedConditions.data
          : { combinator: 'and', rules: [] };
        const entries = rows
          .filter((row) => actorHasEntityAccess(actorCtx, row.legalEntityId))
          .filter((row) => {
            const triggerMap = new Map<string, unknown>([
              ['leaveCarryover.legalEntityId', row.legalEntityId],
              ['leaveCarryover.toYear', row.toYear],
              ['leaveCarryover.expiringSoonCount', row.expiringSoonCount],
              ['leaveCarryover.expiredUnprocessedCount', row.expiredUnprocessedCount],
              ['leaveCarryover.totalAtRiskCount', row.totalAtRiskCount],
              ['leaveCarryover.earliestExpiryOn', row.earliestExpiryOn],
              ['leaveCarryover.bucket', row.bucket],
            ]);
            return evaluateFlowConditions(
              flowConditions,
              triggerMap,
              FLOW_TRIGGER_SPECS['hr.leave.carryover_expiring'].fields,
            );
          })
          .map((row) => ({
            row,
            idempotencyKey: `${keyPrefix}${compactUuid(row.legalEntityId)}:${row.toYear}:${row.bucket}:${row.earliestExpiryOn.replaceAll('-', '')}`,
          }));
        if (entries.length === 0) break;

        const checkKeys = entries.map((e) => e.idempotencyKey);
        const { rows: foundRuns } = await sql<{ idempotency_key: string }>`
          SELECT r.idempotency_key
          FROM ludy_kernel.automation_flow_run r
          WHERE r.org_id = ${ctx.orgId}::uuid
            AND r.flow_id = ${flow.id}::uuid
            AND r.idempotency_key = ANY(${sql.val(checkKeys)}::text[])`.execute(ctx.trx);
        const existing = new Set(foundRuns.map((f) => f.idempotency_key));

        for (const entry of entries) {
          if (candidates.length >= effectiveLimit) break;
          if (existing.has(entry.idempotencyKey)) continue;
          const { row, idempotencyKey } = entry;
          candidates.push({
            triggerEventId: deterministicFlowUuid(`${ctx.orgId}:${idempotencyKey}`),
            triggerEventType: 'hr.leave.carryover_expiring',
            idempotencyKey,
            rawPayload: {
              legalEntityId: row.legalEntityId,
              toYear: row.toYear,
              expiringSoonCount: row.expiringSoonCount,
              expiredUnprocessedCount: row.expiredUnprocessedCount,
              totalAtRiskCount: row.totalAtRiskCount,
              earliestExpiryOn: row.earliestExpiryOn,
              bucket: row.bucket,
            },
          });
        }
        break;
      }

      case 'hr.compliance_doc.expiring_soon': {
        if (!ctx.installed('hr')) break;
        const { rows: appRows } = await sql<{ enabled: boolean }>`
          SELECT ludy_kernel.org_app_on(${ctx.orgId}::uuid, 'hr') AS enabled`.execute(ctx.trx);
        if (appRows[0]?.enabled !== true) break;
        const actingUserId = flow.enabled_by ?? flow.created_by;
        if (!actingUserId) break;
        const actorCtx = await loadAutomationActorContext(ctx, actingUserId);
        if (
          !actorCtx ||
          !actorCtx.activeMember ||
          !actorCtx.accountActive ||
          (actorCtx.role !== 'owner' && actorCtx.role !== 'admin')
        ) {
          break;
        }
        if (flow.legal_entity_id !== null && !actorHasEntityAccess(actorCtx, flow.legal_entity_id)) {
          break;
        }
        if (flow.legal_entity_id === null && !actorCtx.wholeOrg && actorCtx.legalEntityIds.length === 0) {
          break;
        }
        const horizonDays = resolveComplianceDocHorizonDays(cfg);
        const asOfDate = await resolveComplianceDocOrgDate(ctx.trx, ctx.orgId, now);
        const lookup = await ctx.query<HrFlowComplianceDocExpiring[]>(
          'hr.flow.compliance_doc_expiring_eval',
          {
            asOfDate,
            horizonDays,
            legalEntityId: flow.legal_entity_id,
          },
        );
        if (lookup.status !== 'ok') break;
        const rows = lookup.value;
        if (rows.length === 0) break;

        const compactUuid = (id: string) => id.replaceAll('-', '').toLowerCase();
        const keyPrefix = `sched:${flow.id}:compdoc:`;
        const parsedConditions = zFlowConditions.safeParse(flow.conditions);
        const flowConditions: FlowConditions = parsedConditions.success
          ? parsedConditions.data
          : { combinator: 'and', rules: [] };
        const entries = rows
          .filter((row) => actorHasEntityAccess(actorCtx, row.legalEntityId))
          .filter((row) => {
            const triggerMap = new Map<string, unknown>([
              ['complianceDoc.legalEntityId', row.legalEntityId],
              ['complianceDoc.expiredCertCount', row.expiredCertCount],
              ['complianceDoc.expiringCertCount', row.expiringCertCount],
              ['complianceDoc.expiredDocCount', row.expiredDocCount],
              ['complianceDoc.expiringDocCount', row.expiringDocCount],
              ['complianceDoc.missingMandatoryDocCount', row.missingMandatoryDocCount],
              ['complianceDoc.bucket', row.bucket],
            ]);
            return evaluateFlowConditions(
              flowConditions,
              triggerMap,
              FLOW_TRIGGER_SPECS['hr.compliance_doc.expiring_soon'].fields,
            );
          })
          .map((row) => ({
            row,
            idempotencyKey: `${keyPrefix}${compactUuid(row.legalEntityId)}:${row.bucket}:${row.stateDigest}`,
          }));
        if (entries.length === 0) break;

        const checkKeys = entries.map((e) => e.idempotencyKey);
        const { rows: foundRuns } = await sql<{ idempotency_key: string }>`
          SELECT r.idempotency_key
          FROM ludy_kernel.automation_flow_run r
          WHERE r.org_id = ${ctx.orgId}::uuid
            AND r.flow_id = ${flow.id}::uuid
            AND r.idempotency_key = ANY(${sql.val(checkKeys)}::text[])`.execute(ctx.trx);
        const existing = new Set(foundRuns.map((f) => f.idempotency_key));

        for (const entry of entries) {
          if (candidates.length >= effectiveLimit) break;
          if (existing.has(entry.idempotencyKey)) continue;
          const { row, idempotencyKey } = entry;
          candidates.push({
            triggerEventId: deterministicFlowUuid(`${ctx.orgId}:${idempotencyKey}`),
            triggerEventType: 'hr.compliance_doc.expiring_soon',
            idempotencyKey,
            rawPayload: {
              legalEntityId: row.legalEntityId,
              expiredCertCount: row.expiredCertCount,
              expiringCertCount: row.expiringCertCount,
              expiredDocCount: row.expiredDocCount,
              expiringDocCount: row.expiringDocCount,
              missingMandatoryDocCount: row.missingMandatoryDocCount,
              bucket: row.bucket,
            },
          });
        }
        break;
      }

      case 'sign.obligation.renewal_due': {
        const withinDays =
          typeof cfg.withinDays === 'number' && Number.isFinite(cfg.withinDays) && cfg.withinDays >= 1
            ? Math.min(Math.floor(cfg.withinDays), 30)
            : 30;
        const keyPrefix = `sched:${flow.id}:renewal:`;
        // Scan confirmed, non-superseded renewal obligations on completed non-confidential envelopes
        // at 30/14/7-day buckets (d30 / d14 / d7). Strictly excludes hr_contract, meeting_minutes,
        // and private retained envelopes (retained_org_visible = false).
        const { rows: obligations } = await sql<{
          id: string;
          envelope_id: string;
          expiry_date_iso: string;
          exp_key: string;
          days_left: number;
          bucket: string;
        }>`
          WITH eligible AS (
            SELECT
              o.id,
              o.envelope_id,
              pg_catalog.to_char(o.expiry_date, 'YYYY-MM-DD') AS expiry_date_iso,
              pg_catalog.to_char(o.expiry_date, 'YYYYMMDD') AS exp_key,
              (o.expiry_date - (${now}::timestamptz AT TIME ZONE 'Asia/Ho_Chi_Minh')::date)::int AS days_left,
              CASE
                WHEN (o.expiry_date - (${now}::timestamptz AT TIME ZONE 'Asia/Ho_Chi_Minh')::date) <= 7 THEN 'd7'
                WHEN (o.expiry_date - (${now}::timestamptz AT TIME ZONE 'Asia/Ho_Chi_Minh')::date) <= 14 THEN 'd14'
                ELSE 'd30'
              END AS bucket
            FROM ludy_sign.envelope_obligation o
            JOIN ludy_sign.envelope e
              ON e.org_id = o.org_id AND e.id = o.envelope_id
            WHERE o.org_id = ${ctx.orgId}::uuid
              AND ludy_kernel.org_app_on(o.org_id, 'sign')
              AND o.status = 'confirmed'
              AND o.superseded_by_envelope_id IS NULL
              AND o.expiry_date IS NOT NULL
              AND o.expiry_date >= (${now}::timestamptz AT TIME ZONE 'Asia/Ho_Chi_Minh')::date
              AND o.expiry_date <= (${now}::timestamptz AT TIME ZONE 'Asia/Ho_Chi_Minh')::date + ${withinDays}::int
              AND e.status = 'completed'
              AND e.source_kind = ANY(${sql.val([...SIGN_FLOW_ALLOWED_SOURCE_KINDS])}::text[])
              AND e.source_kind NOT IN ('hr_contract', 'meeting_minutes')
              AND e.retained_org_visible IS DISTINCT FROM false
          )
          SELECT el.id, el.envelope_id, el.expiry_date_iso, el.exp_key, el.days_left, el.bucket
          FROM eligible el
          WHERE NOT EXISTS (
            SELECT 1 FROM ludy_kernel.automation_flow_run r
            WHERE r.org_id = ${ctx.orgId}::uuid
              AND r.flow_id = ${flow.id}::uuid
              AND r.idempotency_key = ${keyPrefix} || el.id::text || ':' || el.exp_key || ':' || el.bucket
          )
          AND NOT EXISTS (
            SELECT 1 FROM ludy_kernel.proposal p
            WHERE p.org_id = ${ctx.orgId}::uuid
              AND p.status = 'pending'
              AND p.command = ${SIGN_FLOW_DRAFT_COMMAND}
              AND p.payload ->> 'relationshipKind' = 'renewal'
              AND p.payload ->> 'sourceEnvelopeId' = el.envelope_id::text
          )
          AND NOT EXISTS (
            SELECT 1 FROM ludy_sign.envelope child
            WHERE child.org_id = ${ctx.orgId}::uuid
              AND child.parent_envelope_id = el.envelope_id
              AND child.relationship_kind = 'renewal'
              AND child.status NOT IN ('voided', 'declined', 'expired')
          )
          ORDER BY el.days_left ASC, el.id ASC
          LIMIT ${effectiveLimit}`.execute(ctx.trx);
        for (const ob of obligations) {
          const daysUntilRenewal = Math.max(0, ob.days_left);
          const idempotencyKey = `${keyPrefix}${ob.id}:${ob.exp_key}:${ob.bucket}`;
          candidates.push({
            triggerEventId: deterministicFlowUuid(`${ctx.orgId}:${idempotencyKey}`),
            triggerEventType: 'sign.obligation.renewal_due',
            idempotencyKey,
            rawPayload: {
              obligationId: ob.id,
              envelopeId: ob.envelope_id,
              expiryDate: ob.expiry_date_iso,
              daysUntilRenewal,
              bucket: ob.bucket,
            },
          });
        }
        break;
      }

      case 'sign.installment.due': {
        // eSign envelopes are org-scoped (no legal_entity_id column); fail closed for entity-scoped
        // flows or branch-scoped acting users (matching sign_ops_pulse).
        if (flow.legal_entity_id !== null) {
          break;
        }
        const actingUserId = flow.enabled_by ?? flow.created_by;
        if (!actingUserId) {
          break;
        }
        const actorCtx = await loadAutomationActorContext(ctx, actingUserId);
        if (!actorCtx || !actorCtx.activeMember || !actorCtx.accountActive || !actorCtx.wholeOrg) {
          break;
        }
        const withinDays =
          typeof cfg.withinDays === 'number' && Number.isFinite(cfg.withinDays) && cfg.withinDays >= 0
            ? Math.min(Math.floor(cfg.withinDays), 30)
            : 7;
        const keyPrefix = `sched:${flow.id}:installment:`;
        // Scan pending/overdue installments on active or completed non-confidential envelopes.
        // Deduplicated idempotently per (flow_id, installment_id, due_date, bucket).
        const { rows: installments } = await sql<{
          id: string;
          envelope_id: string;
          seq: number;
          amount: string;
          currency: string;
          due_date_iso: string;
          due_key: string;
          days_until_due: number;
          bucket: string;
        }>`
          WITH eligible AS (
            SELECT
              ei.id,
              ei.envelope_id,
              ei.seq,
              ei.amount::text AS amount,
              ei.currency,
              pg_catalog.to_char(ei.due_date, 'YYYY-MM-DD') AS due_date_iso,
              pg_catalog.to_char(ei.due_date, 'YYYYMMDD') AS due_key,
              (ei.due_date - (${now}::timestamptz AT TIME ZONE 'Asia/Ho_Chi_Minh')::date)::int AS days_until_due,
              CASE
                WHEN (ei.due_date - (${now}::timestamptz AT TIME ZONE 'Asia/Ho_Chi_Minh')::date) < 0 THEN 'overdue'
                WHEN (ei.due_date - (${now}::timestamptz AT TIME ZONE 'Asia/Ho_Chi_Minh')::date) = 0 THEN 'd0'
                WHEN (ei.due_date - (${now}::timestamptz AT TIME ZONE 'Asia/Ho_Chi_Minh')::date) <= 3 THEN 'd3'
                WHEN (ei.due_date - (${now}::timestamptz AT TIME ZONE 'Asia/Ho_Chi_Minh')::date) <= 7 THEN 'd7'
                ELSE 'd30'
              END AS bucket
            FROM ludy_sign.envelope_installment ei
            JOIN ludy_sign.envelope e
              ON e.org_id = ei.org_id AND e.id = ei.envelope_id
            WHERE ei.org_id = ${ctx.orgId}::uuid
              AND ludy_kernel.org_app_on(ei.org_id, 'sign')
              AND ei.status = 'pending'
              AND ei.due_date IS NOT NULL
              AND ei.due_date <= (${now}::timestamptz AT TIME ZONE 'Asia/Ho_Chi_Minh')::date + ${withinDays}::int
              AND e.status IN ('sent', 'in_progress', 'completed')
              AND e.source_kind = ANY(${sql.val([...SIGN_FLOW_ALLOWED_SOURCE_KINDS])}::text[])
              AND e.source_kind NOT IN ('hr_contract', 'meeting_minutes')
              AND e.retained_org_visible IS DISTINCT FROM false
          )
          SELECT el.id, el.envelope_id, el.seq, el.amount, el.currency, el.due_date_iso, el.due_key, el.days_until_due, el.bucket
          FROM eligible el
          WHERE NOT EXISTS (
            SELECT 1 FROM ludy_kernel.automation_flow_run r
            WHERE r.org_id = ${ctx.orgId}::uuid
              AND r.flow_id = ${flow.id}::uuid
              AND r.idempotency_key = ${keyPrefix} || el.id::text || ':' || el.due_key || ':' || el.bucket
          )
          ORDER BY el.days_until_due ASC, el.seq ASC, el.id ASC
          LIMIT ${effectiveLimit}`.execute(ctx.trx);
        for (const inst of installments) {
          const overdueDays = Math.max(0, -inst.days_until_due);
          const idempotencyKey = `${keyPrefix}${inst.id}:${inst.due_key}:${inst.bucket}`;
          candidates.push({
            triggerEventId: deterministicFlowUuid(`${ctx.orgId}:${idempotencyKey}`),
            triggerEventType: 'sign.installment.due',
            idempotencyKey,
            rawPayload: {
              installmentId: inst.id,
              envelopeId: inst.envelope_id,
              seq: inst.seq,
              amount: formatSignInstallmentAmount(inst.amount),
              currency: inst.currency || 'VND',
              dueDate: inst.due_date_iso,
              daysUntilDue: inst.days_until_due,
              overdueDays,
              bucket: inst.bucket,
            },
          });
        }
        break;
      }

      case 'schedule.cron': {
        // Fail closed when a legacy or direct-DB row lacks a valid hour (or violates mutual exclusion).
        if (validateFlowTriggerConfig('schedule.cron', cfg) !== null) break;
        const targetHour = cfg.hour as number;
        if (targetHour !== clock.hour) break;
        if (typeof cfg.weekday === 'number' && cfg.weekday !== clock.weekday) break;
        if (typeof cfg.dayOfMonth === 'number') {
          // Clamp days 29..31 to the last calendar day of shorter months so monthly flows run once per month.
          const effectiveDay = Math.min(cfg.dayOfMonth, daysInCalendarMonth(clock.year, clock.month));
          if (effectiveDay !== clock.dayOfMonth) break;
        }
        const windowKey = `${clock.date}T${String(clock.hour).padStart(2, '0')}`;
        const idempotencyKey = `sched:${flow.id}:cron:${windowKey}`;
        if (!(await alreadyHasRun(idempotencyKey))) {
          candidates.push({
            triggerEventId: deterministicFlowUuid(`${ctx.orgId}:${idempotencyKey}`),
            triggerEventType: 'schedule.cron',
            idempotencyKey,
            rawPayload: {
              weekday: clock.weekday,
              dayOfMonth: clock.dayOfMonth,
              hour: clock.hour,
            },
          });
        }
        break;
      }
    }

  // Advance the fair-rotation cursor for non-cron flows and for cron flows that had nothing due
  // in this hour. When a due schedule.cron flow returns a candidate, defer stamping last_swept_at
  // until kernel.flow.dispatch actually records the run so a transient enqueue failure, deadline,
  // or org concurrency cap never silently drops the hourly/daily/monthly cron run.
  return {
    candidates,
    orgActive,
    triggerEvent,
    moduleDisabled: false,
    shouldStampSwept: triggerEvent !== 'schedule.cron' || candidates.length === 0,
    evaluatedAt,
  };
}

// Read-only system query used by the 15-minute schedule sweep so empty ticks write zero
// audit_event rows (#14101). Pair with kernel.flow.mark_swept only when last_swept_at must advance.
export const flowScheduleCandidatesQuery = defineQuery({
  name: 'kernel.flow.schedule_candidates_eval',
  input: zFlowScheduleCandidatesInput,
  access: 'system',
  handler: async (ctx, input): Promise<FlowScheduleCandidatesEvalResult> => {
    const { rows } = await sql<{ now: Date | string }>`SELECT pg_catalog.now() AS now`.execute(ctx.trx);
    const rawNow = rows[0]?.now;
    const now = rawNow instanceof Date ? rawNow : rawNow ? new Date(rawNow) : new Date();
    return evaluateFlowScheduleCandidates(ctx, input, now);
  },
});

export const flowScheduleCandidates = defineCommand({
  name: 'kernel.flow.schedule_candidates',
  input: zFlowScheduleCandidatesInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  target: (input) => ({ type: 'kernel.automation_flow', id: input.flowId }),
  handler: async (ctx, input): Promise<FlowScheduleCandidatesResult> => {
    const evalRes = await evaluateFlowScheduleCandidates(ctx, input, ctx.now);
    if (evalRes.shouldStampSwept) {
      await ctx.trx
        .updateTable('ludy_kernel.automation_flow')
        .set({ last_swept_at: ctx.now })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.flowId)
        .where('status', '=', 'enabled')
        .where('trigger_type', '=', 'schedule')
        .execute();
    }
    return evalRes.orgActive !== undefined
      ? { candidates: evalRes.candidates, orgActive: evalRes.orgActive }
      : { candidates: evalRes.candidates };
  },
});

// Bounded per-org system command advancing last_swept_at for checked scheduled flows (#14101)
// so fair rotation and hourly cron suppression stay on the single Runtime.execute() write path
// with at most one audit_event row per org instead of one+ per flow per tick.
export const flowMarkSwept = defineCommand({
  name: 'kernel.flow.mark_swept',
  input: z.strictObject({
    flowIds: z.array(zId).min(1).max(500),
    sweptAt: z.iso.datetime({ offset: true }).optional(),
  }),
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  handler: async (ctx, input): Promise<FlowMarkSweptResult> => {
    if (ctx.actor.type !== 'system') {
      throw new DomainError('FORBIDDEN', 403, 'Only the system actor may mark flows swept');
    }
    const uniqueFlowIds = [...new Set(input.flowIds)];
    const nowMs = ctx.now.getTime();
    const minMs = nowMs - 10 * 60_000;
    const requestedMs = input.sweptAt ? new Date(input.sweptAt).getTime() : nowMs;
    const clampedMs = Number.isFinite(requestedMs)
      ? Math.min(nowMs, Math.max(minMs, requestedMs))
      : nowMs;
    const effectiveSweptAt = new Date(clampedMs);
    const { rows: updated } = await sql<{ id: string }>`
      UPDATE ludy_kernel.automation_flow
      SET last_swept_at = GREATEST(COALESCE(last_swept_at, '1970-01-01T00:00:00Z'::timestamptz), ${effectiveSweptAt}::timestamptz)
      WHERE org_id = ${ctx.orgId}::uuid
        AND id = ANY(${sql.val(uniqueFlowIds)}::uuid[])
        AND status = 'enabled'
        AND trigger_type = 'schedule'
      RETURNING id`.execute(ctx.trx);
    ctx.audit({ flow_count: updated.length });
    return { updated: updated.length };
  },
});

export const flowTemplatesList = defineQuery({
  name: 'kernel.flow.templates.list',
  input: zFlowTemplatesListInput,
  access: ALL_ROLES,
  handler: async (ctx): Promise<FlowTemplateView[]> => {
    const offApps = await offAppsOf(ctx.trx, ctx.orgId);
    const existing = await ctx.trx
      .selectFrom('ludy_kernel.automation_flow')
      .select(['id', 'template_key'])
      .where('org_id', '=', ctx.orgId)
      .where('template_key', 'is not', null)
      .where('status', '!=', 'archived')
      .execute();

    const byTemplate = new Map<string, string[]>();
    for (const row of existing) {
      if (!row.template_key) continue;
      const list = byTemplate.get(row.template_key) ?? [];
      list.push(row.id);
      byTemplate.set(row.template_key, list);
    }

    const result: FlowTemplateView[] = [];
    for (const spec of FLOW_STARTER_TEMPLATES) {
      const sampleSteps = spec.buildSteps({ builtinKey: 'client-contract-delivery' });
      const derived = computeFlowDerivedMeta(spec.triggerEvent, sampleSteps);
      const missingModules: string[] = [];
      for (const mod of derived.requiredModules) {
        if (mod === 'kernel') continue;
        if (ctx.appEnabled) {
          if (!(await ctx.appEnabled(mod))) missingModules.push(mod);
        } else if (!ctx.installed(mod) || offApps.includes(mod)) {
          missingModules.push(mod);
        }
      }
      let autoActionCount = 0;
      let proposalActionCount = 0;
      for (const step of sampleSteps) {
        const meta = FLOW_ACTION_REGISTRY[step.actionType];
        if (meta.mode === 'auto') autoActionCount += 1;
        else if (meta.mode === 'proposal') proposalActionCount += 1;
      }
      result.push({
        templateKey: spec.templateKey,
        titleVi: spec.titleVi,
        titleEn: spec.titleEn,
        descriptionVi: spec.descriptionVi,
        descriptionEn: spec.descriptionEn,
        category: spec.category,
        triggerType: spec.triggerType,
        triggerEvent: spec.triggerEvent,
        requiredModules: derived.requiredModules,
        missingModules,
        readyForOrg: missingModules.length === 0,
        hasAiStep: spec.hasAiStep,
        maxRisk: derived.maxRisk,
        autoActionCount,
        proposalActionCount,
        installedFlowIds: byTemplate.get(spec.templateKey) ?? [],
      });
    }
    return result;
  },
});

export const flowInstallTemplate = defineCommand({
  name: 'kernel.flow.install_template',
  input: zFlowInstallTemplateInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: ADMIN_ROLES,
  handler: async (ctx, input): Promise<FlowView> => {
    if (ctx.actor.type !== 'user') {
      throw new DomainError('FORBIDDEN', 403, 'Only an owner or admin may install a flow template');
    }
    const spec = FLOW_STARTER_TEMPLATE_BY_KEY.get(input.templateKey);
    if (!spec) {
      throw new DomainError('NOT_FOUND', 404, `Unknown flow template: ${input.templateKey}`);
    }

    const overrides = input.overrides ?? {};
    const legalEntityId = input.legalEntityId ?? null;
    if (legalEntityId) {
      await assertLegalEntityExistsAndAccessible(ctx.trx, ctx.orgId, legalEntityId);
    }

    // Serialize installs of the same template within an org so concurrent tabs or admins cannot insert duplicates.
    await assertTemplateNotAlreadyInstalled(ctx.trx, ctx.orgId, spec.templateKey);

    const privateSourceTemplates = new Set([
      'project_budget_80pct_alert',
      'meeting_minutes_followup_tasks',
      'expense_budget_threshold_alert',
      'hr_approval_waiting_notify',
      'hr_payslip_published_close_tasks',
      'hr_journey_overdue_followup',
      'hr_overtime_cap_warning_review',
      'shift_staffing_gap_review',
      'leave_carryover_expiring_review',
      'compliance_doc_expiring_review',
    ]);
    let channelId: string | null = overrides.channelId ?? null;
    if (!channelId && !privateSourceTemplates.has(spec.templateKey)) {
      // Only auto-select a public channel the installer belongs to (never a DM or private channel),
      // and never auto-bind private-source templates (projects/meetings) to a public default channel (#13631).
      const ch = await ctx.trx
        .selectFrom('ludy_messenger.channel as c')
        .innerJoin('ludy_messenger.channel_member as cm', (join) =>
          join.onRef('cm.org_id', '=', 'c.org_id').onRef('cm.channel_id', '=', 'c.id'),
        )
        .select('c.id')
        .where('c.org_id', '=', ctx.orgId)
        .where('cm.user_id', '=', ctx.actor.userId)
        .where('c.kind', '=', 'public')
        .where('c.archived_at', 'is', null)
        .orderBy('c.is_default', 'desc')
        .orderBy('c.created_at', 'asc')
        .limit(1)
        .executeTakeFirst();
      channelId = ch?.id ?? null;
    }

    let projectId: string | null = overrides.projectId ?? null;
    if (!projectId && !privateSourceTemplates.has(spec.templateKey)) {
      const proj = await ctx.trx
        .selectFrom('ludy_projects.project')
        .select('id')
        .where('org_id', '=', ctx.orgId)
        .where('status', '=', 'active')
        .where('is_template', '=', false)
        .where('visibility', '=', 'org')
        .orderBy('created_at', 'asc')
        .limit(1)
        .executeTakeFirst();
      projectId = proj?.id ?? null;
    }

    let wonStageId: string | null = overrides.stageId ?? null;
    if (!wonStageId) {
      const stage = await ctx.trx
        .selectFrom('ludy_crm.pipeline_stage as s')
        .innerJoin('ludy_crm.pipeline as p', (join) =>
          join.onRef('p.org_id', '=', 's.org_id').onRef('p.id', '=', 's.pipeline_id'),
        )
        .select('s.id')
        .where('s.org_id', '=', ctx.orgId)
        .where('p.archived_at', 'is', null)
        .where('s.kind', '=', 'won')
        .orderBy('p.is_default', 'desc')
        .orderBy('p.position', 'asc')
        .orderBy('s.position', 'asc')
        .limit(1)
        .executeTakeFirst();
      wonStageId = stage?.id ?? null;
    }

    let assigneePositionId: string | null = overrides.assigneePositionId ?? null;
    if (!assigneePositionId) {
      const pos = await ctx.trx
        .selectFrom('ludy_kernel.position')
        .select('id')
        .where('org_id', '=', ctx.orgId)
        .where('holder_user_id', '=', ctx.actor.userId)
        .where('status', '=', 'active')
        .orderBy('created_at', 'asc')
        .limit(1)
        .executeTakeFirst();
      assigneePositionId = pos?.id ?? null;
    }

    const defaults: FlowTemplateDefaults = {
      channelId,
      projectId,
      builtinKey: overrides.builtinKey ?? 'client-contract-delivery',
      wonStageId,
      assigneeUserId: overrides.assigneeUserId !== undefined ? overrides.assigneeUserId : ctx.actor.userId,
      assigneePositionId,
      legalEntityId,
    };

    const steps = zFlowSteps.parse(spec.buildSteps(defaults));
    validateConditionFields(spec.triggerEvent, spec.conditions);
    validateStepConditions(spec.triggerEvent, steps);
    const derived = computeFlowDerivedMeta(spec.triggerEvent, steps);

    const offApps = await offAppsOf(ctx.trx, ctx.orgId);
    let allModulesReady = true;
    for (const mod of derived.requiredModules) {
      if (mod === 'kernel') continue;
      if (ctx.appEnabled) {
        if (!(await ctx.appEnabled(mod))) {
          allModulesReady = false;
          break;
        }
      } else if (!ctx.installed(mod) || offApps.includes(mod)) {
        allModulesReady = false;
        break;
      }
    }

    // Keep template in draft if any step still lacks a required target destination (channel/project/stage/assignee).
    const allTargetsReady = findMissingFlowStepTargets(steps).length === 0;

    const shouldEnable = input.enable && allModulesReady && allTargetsReady;
    if (shouldEnable) {
      await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('automation_flow_enable:' || ${ctx.orgId}::text))`.execute(
        ctx.trx,
      );
      const enabledCounts = await ctx.trx
        .selectFrom('ludy_kernel.automation_flow')
        .select([
          sql<number>`count(*)::int`.as('total'),
          sql<number>`count(*) FILTER (WHERE trigger_type = 'schedule')::int`.as('scheduled'),
        ])
        .where('org_id', '=', ctx.orgId)
        .where('status', '=', 'enabled')
        .executeTakeFirst();

      if ((enabledCounts?.total ?? 0) >= FLOW_LIMITS.MAX_ENABLED_FLOWS_PER_ORG) {
        throw new DomainError(
          'FLOW_LIMIT_REACHED',
          422,
          `At most ${FLOW_LIMITS.MAX_ENABLED_FLOWS_PER_ORG} flows may be enabled per organization`,
        );
      }
      if (
        spec.triggerType === 'schedule' &&
        (enabledCounts?.scheduled ?? 0) >= FLOW_LIMITS.MAX_SCHEDULED_FLOWS_PER_ORG
      ) {
        throw new DomainError(
          'FLOW_LIMIT_REACHED',
          422,
          `At most ${FLOW_LIMITS.MAX_SCHEDULED_FLOWS_PER_ORG} scheduled flows may be enabled per organization`,
        );
      }
    }

    const locale = input.locale ?? 'vi';
    const defaultTitle = locale === 'en' ? spec.titleEn : spec.titleVi;
    const defaultDescription = locale === 'en' ? spec.descriptionEn : spec.descriptionVi;

    const inserted = await ctx.trx
      .insertInto('ludy_kernel.automation_flow')
      .values({
        org_id: ctx.orgId,
        name: (input.name ?? defaultTitle).slice(0, 120),
        description: defaultDescription.slice(0, 500),
        template_key: spec.templateKey,
        status: shouldEnable ? 'enabled' : 'draft',
        trigger_type: spec.triggerType,
        trigger_event: spec.triggerEvent,
        trigger_config: JSON.stringify(spec.triggerConfig),
        conditions: JSON.stringify(spec.conditions),
        steps: JSON.stringify(steps),
        required_modules: derived.requiredModules,
        max_risk: derived.maxRisk,
        legal_entity_id: legalEntityId,
        created_by: ctx.actor.userId,
        updated_by: ctx.actor.userId,
        logic_author_ids: [ctx.actor.userId],
        enabled_by: shouldEnable ? ctx.actor.userId : null,
        enabled_at: shouldEnable ? ctx.now : null,
      })
      .returningAll()
      .executeTakeFirstOrThrow();

    ctx.audit({
      flow_id: inserted.id,
      template_key: spec.templateKey,
      status: inserted.status,
      max_risk: inserted.max_risk,
    });
    await ctx.activity(
      'kernel.automation_flow',
      inserted.id,
      'flow.template_installed',
      `Installed starter flow template ${spec.templateKey}`,
    );
    return mapFlowRow(inserted);
  },
});

export const automationFlowCommands: CommandDef<any, any>[] = [
  flowCreate,
  flowUpdate,
  flowEnable,
  flowPause,
  flowArchive,
  flowDispatch,
  flowProposalRequest,
  flowAiPreflight,
  flowRecordAiStep,
  flowScheduleCandidates,
  flowMarkSwept,
  flowInstallTemplate,
];

export const automationFlowQueries: QueryDef<any, any>[] = [
  flowList,
  flowGet,
  flowRunsList,
  flowDryRun,
  flowTemplatesList,
  flowScheduleCandidatesQuery,
];
