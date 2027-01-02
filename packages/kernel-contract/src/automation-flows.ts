// SPDX-License-Identifier: AGPL-3.0-only
// Contracts, schemas, registries, and oRPC definitions for Ludy Flows (#13408, Refs #13365, docs/plan/ludy-flows.md).
import { oc } from '@orpc/contract';
import { z } from 'zod';
import {
  HR_JOURNEY_KINDS,
  HR_JOURNEY_MILESTONES,
  HR_JOURNEY_OWNER_ROLES,
} from './hr-journey.ts';
import { zHrOvertimeAnnualCapHours } from './hr-overtime.ts';
import { zId } from './schemas.ts';
import { STOCK_EXPIRY_WARN_DAYS_MAX, STOCK_LEAD_DAYS_MAX } from './stock.ts';

export const FLOW_STATUSES = ['draft', 'enabled', 'paused', 'archived'] as const;
export type FlowStatus = (typeof FLOW_STATUSES)[number];

export const FLOW_TRIGGER_TYPES = ['event', 'schedule'] as const;
export type FlowTriggerType = (typeof FLOW_TRIGGER_TYPES)[number];

export const FLOW_RISKS = ['R0', 'R1', 'R2', 'R3'] as const;
export type FlowRisk = (typeof FLOW_RISKS)[number];

export const FLOW_RUN_STATUSES = [
  'queued',
  'running',
  'waiting_ai',
  'succeeded',
  'partial',
  'waiting_approval',
  'skipped',
  'failed',
  'blocked',
] as const;
export type FlowRunStatus = (typeof FLOW_RUN_STATUSES)[number];

export const FLOW_STEP_KINDS = ['action', 'ai'] as const;
export type FlowStepKind = (typeof FLOW_STEP_KINDS)[number];

export const FLOW_STEP_EXECUTION_MODES = [
  'auto_executed',
  'proposal_enqueued',
  'ai_executed',
  'ai_fallback',
  'skipped',
] as const;
export type FlowStepExecutionMode = (typeof FLOW_STEP_EXECUTION_MODES)[number];

export const FLOW_STEP_STATUSES = [
  'running',
  'succeeded',
  'waiting_approval',
  'skipped',
  'failed',
  'refused',
] as const;
export type FlowStepStatus = (typeof FLOW_STEP_STATUSES)[number];

export const FLOW_EVENT_TRIGGER_EVENTS = [
  'crm.deal.won',
  'crm.deal.stage_changed',
  'crm.quote.accepted',
  'crm.booking.scheduled',
  'crm.booking.cancelled',
  'sign.envelope.completed',
  'finance.payment_collection.received',
  'finance.voucher.recorded',
  'finance.bank.imported',
  'finance.portal_list.recorded',
  'projects.task.created',
  'projects.cycle.completed',
  'projects.budget.threshold_crossed',
  'meetings.minutes.published',
  'hr.leave.approved',
  'hr.approval.waiting',
  'hr.payslip.published',
  'kernel.conversation.inbound_recorded',
  'kernel.proposal.original_flagged',
  'social.variant.outperforming',
] as const;
export type FlowEventTriggerEvent = (typeof FLOW_EVENT_TRIGGER_EVENTS)[number];

export const FLOW_SCHEDULE_TRIGGER_EVENTS = [
  'crm.deal.stale',
  'sign.envelope.expiring_soon',
  'sign.envelope.attention_needed',
  'sign.obligation.renewal_due',
  'sign.installment.due',
  'sign.seal_cert.expiring_soon',
  'sign.scheduled_send.missed',
  'finance.invoice.overdue',
  'finance.payable.overdue',
  'finance.advance.overdue',
  'finance.bank.balance_mismatch',
  'finance.expense_budget.threshold_crossed',
  'finance.recurring_expense.due',
  'finance.month_end.approaching',
  'finance.tax_deadline.approaching',
  'finance.stock.low',
  'finance.fx.revaluation_due',
  'finance.depreciation.due',
  'finance.recurring_sales.due',
  'finance.stock_lot.expiring_soon',
  'finance.fct.unassessed_due',
  'finance.missing_invoices.detected',
  'finance.document_request.overdue',
  'finance.balance_confirmation.disputed_unhandled',
  'finance.einvoice_notice.pending_followup',
  'finance.misa_amis_push.attention_needed',
  'finance.bank_feed.sync_attention',
  'finance.einvoice_draft.stuck_or_failed',
  'finance.stock_count.draft_overdue',
  'finance.disbursement_batch.attention_needed',
  'hr.probation.ending_soon',
  'hr.contract.expiring_soon',
  'hr.journey.overdue',
  'hr.overtime.cap_warning',
  'hr.shift.staffing_gap',
  'hr.leave.carryover_expiring',
  'hr.compliance_doc.expiring_soon',
  'schedule.cron',
] as const;
export type FlowScheduleTriggerEvent = (typeof FLOW_SCHEDULE_TRIGGER_EVENTS)[number];

export const FLOW_TRIGGER_EVENTS = [
  ...FLOW_EVENT_TRIGGER_EVENTS,
  ...FLOW_SCHEDULE_TRIGGER_EVENTS,
] as const;
export type FlowTriggerEvent = (typeof FLOW_TRIGGER_EVENTS)[number];

export const FLOW_AUTO_RUN_ACTIONS = [
  'projects.flow.create_project_from_template',
  'projects.flow.create_task',
  'kernel.flow.create_task',
  'crm.flow.move_deal',
  'kernel.flow.assign_conversation',
  'kernel.flow.add_conversation_note',
  'kernel.calendar.leave_block_add',
  'messenger.message.system_post',
  'kernel.notification.dispatch',
] as const;
export type FlowAutoRunAction = (typeof FLOW_AUTO_RUN_ACTIONS)[number];

export const FLOW_PROPOSAL_ACTIONS = [
  'finance.voucher.record',
  'finance.einvoice.issue',
  'finance.einvoice_draft.create_approved',
  'finance.payment_reminder.send_approved',
  'kernel.conversation.reply_approved',
  'crm.quote.send_approved',
  'crm.booking.zns_remind_approved',
  'crm.order.zns_notify_approved',
  'ads.campaign.launch',
  'email.campaign.schedule_approved',
  'sign.envelope_draft.create_approved',
] as const;
export type FlowProposalAction = (typeof FLOW_PROPOSAL_ACTIONS)[number];

export const FLOW_AI_ACTIONS = [
  'ai.classify',
  'ai.extract',
  'ai.summarize',
  'ai.draft',
] as const;
export type FlowAiAction = (typeof FLOW_AI_ACTIONS)[number];

export const FLOW_ALLOWED_ACTIONS = [
  ...FLOW_AUTO_RUN_ACTIONS,
  ...FLOW_PROPOSAL_ACTIONS,
  ...FLOW_AI_ACTIONS,
] as const;
export type FlowAllowedAction = (typeof FLOW_ALLOWED_ACTIONS)[number];

export const FLOW_CONDITION_OPS = [
  'eq',
  'neq',
  'in',
  'not_in',
  'gt',
  'gte',
  'lt',
  'lte',
  'contains',
  'not_contains',
  'starts_with',
  'is_set',
  'is_empty',
] as const;
export type FlowConditionOp = (typeof FLOW_CONDITION_OPS)[number];

export const FLOW_AI_UNAVAILABLE_MODES = [
  'use_deterministic_fallback',
  'skip_step',
  'stop_run',
] as const;
export type FlowAiUnavailableMode = (typeof FLOW_AI_UNAVAILABLE_MODES)[number];

export const FLOW_LIMITS = {
  MAX_ENABLED_FLOWS_PER_ORG: 30,
  MAX_SCHEDULED_FLOWS_PER_ORG: 10,
  MAX_STEPS_PER_FLOW: 8,
  MAX_CONDITION_DEPTH: 2,
  MAX_CONDITION_LEAVES: 15,
  MAX_IN_LIST_ITEMS: 25,
  MAX_STRING_OPERAND_LENGTH: 200,
  MAX_TRIGGER_CONFIG_BYTES: 4096,
  MAX_CONDITIONS_BYTES: 8192,
  MAX_STEPS_BYTES: 16384,
  MAX_STEP_SUMMARY_BYTES: 4096,
  MAX_RECURSION_DEPTH: 3,
  MAX_RUNS_PER_FLOW_HOUR: 60,
  MAX_RUNS_PER_FLOW_DAY: 500,
  MAX_RUNS_PER_ORG_HOUR: 300,
  MAX_RUNS_PER_ORG_DAY: 2000,
  MAX_CONCURRENT_ACTIVE_RUNS_PER_ORG: 5,
  CIRCUIT_BREAKER_CONSECUTIVE_FAILS: 10,
  LEASE_SECONDS: 120,
  DRY_RUN_LIMIT: 20,
} as const;

const zConditionScalar = z.union([
  z.string().max(FLOW_LIMITS.MAX_STRING_OPERAND_LENGTH),
  z.number().finite(),
  z.boolean(),
]);

const zConditionList = z
  .array(z.union([z.string().max(FLOW_LIMITS.MAX_STRING_OPERAND_LENGTH), z.number().finite()]))
  .min(1)
  .max(FLOW_LIMITS.MAX_IN_LIST_ITEMS);

export const zFlowConditionLeaf = z.strictObject({
  kind: z.literal('rule'),
  field: z.string().regex(/^[a-z][a-zA-Z0-9_]*(\.[a-z][a-zA-Z0-9_]*){1,3}$/),
  op: z.enum(FLOW_CONDITION_OPS),
  value: z.union([zConditionScalar, zConditionList]).optional(),
});
export type FlowConditionLeaf = z.infer<typeof zFlowConditionLeaf>;

export interface FlowConditionGroup {
  kind?: 'group' | undefined;
  combinator: 'and' | 'or';
  rules: ReadonlyArray<FlowConditionLeaf | FlowConditionGroup>;
}

const zNestedConditionGroup = z.strictObject({
  kind: z.literal('group'),
  combinator: z.enum(['and', 'or']),
  rules: z.array(zFlowConditionLeaf).max(FLOW_LIMITS.MAX_CONDITION_LEAVES),
});

const UTF8_ENCODER = new TextEncoder();

function formatPgJsonbNumber(value: number): string {
  if (!Number.isFinite(value)) return 'null';
  const raw = JSON.stringify(value);
  const expIdx = raw.indexOf('e');
  if (expIdx === -1) return raw;
  const negative = raw.startsWith('-');
  const mantissa = negative ? raw.slice(1, expIdx) : raw.slice(0, expIdx);
  const exp = Number.parseInt(raw.slice(expIdx + 1), 10);
  const dotIdx = mantissa.indexOf('.');
  const intPart = dotIdx === -1 ? mantissa : mantissa.slice(0, dotIdx);
  const fracPart = dotIdx === -1 ? '' : mantissa.slice(dotIdx + 1);
  const digits = intPart + fracPart;
  const sign = negative ? '-' : '';
  if (exp >= 0) {
    const shift = exp - fracPart.length;
    if (shift >= 0) {
      return `${sign}${digits}${'0'.repeat(shift)}`;
    }
    const splitAt = intPart.length + exp;
    return `${sign}${digits.slice(0, splitAt)}.${digits.slice(splitAt)}`;
  }
  const leadingZeros = -exp - intPart.length;
  if (leadingZeros >= 0) {
    return `${sign}0.${'0'.repeat(leadingZeros)}${digits}`;
  }
  const splitAt = intPart.length + exp;
  return `${sign}${digits.slice(0, splitAt)}.${digits.slice(splitAt)}`;
}

function resolveJsonValue(value: unknown, key: string): unknown {
  if (
    value !== null &&
    typeof value === 'object' &&
    typeof (value as { toJSON?: unknown }).toJSON === 'function'
  ) {
    const converted = (value as { toJSON: (k: string) => unknown }).toJSON(key);
    if (converted !== value) return converted;
  }
  return value;
}

function isJsonOmitted(value: unknown): boolean {
  return value === undefined || typeof value === 'function' || typeof value === 'symbol';
}

// Match PostgreSQL jsonb::text formatting (": " and ", ", plain decimal numbers, and JSON.stringify
// toJSON/omission rules) so size checks never lag behind DB CHECK (octet_length(...::text) <= N).
function serializeResolvedPgJsonbText(resolved: unknown): string {
  if (resolved === null || isJsonOmitted(resolved)) {
    return 'null';
  }
  if (typeof resolved === 'number') {
    return formatPgJsonbNumber(resolved);
  }
  if (typeof resolved !== 'object') {
    return JSON.stringify(resolved) ?? 'null';
  }
  if (resolved instanceof Number) {
    return formatPgJsonbNumber(resolved.valueOf());
  }
  if (resolved instanceof String) {
    return JSON.stringify(resolved.valueOf());
  }
  if (resolved instanceof Boolean) {
    return resolved.valueOf() ? 'true' : 'false';
  }
  if (Array.isArray(resolved)) {
    const items: string[] = [];
    for (let i = 0; i < resolved.length; i += 1) {
      items.push(serializeResolvedPgJsonbText(resolveJsonValue(resolved[i], String(i))));
    }
    return `[${items.join(', ')}]`;
  }
  const entries: string[] = [];
  for (const [k, rawV] of Object.entries(resolved as Record<string, unknown>)) {
    const v = resolveJsonValue(rawV, k);
    if (isJsonOmitted(v)) continue;
    entries.push(`${JSON.stringify(k)}: ${serializeResolvedPgJsonbText(v)}`);
  }
  return `{${entries.join(', ')}}`;
}

export function pgJsonbByteLength(value: unknown): number {
  return UTF8_ENCODER.encode(serializeResolvedPgJsonbText(resolveJsonValue(value, ''))).byteLength;
}

export const zFlowConditions = z
  .strictObject({
    kind: z.literal('group').optional(),
    combinator: z.enum(['and', 'or']),
    rules: z.array(z.union([zFlowConditionLeaf, zNestedConditionGroup])).max(FLOW_LIMITS.MAX_CONDITION_LEAVES),
  })
  .superRefine((group, ctx) => {
    let leaves = 0;
    for (const item of group.rules) {
      if (item.kind === 'rule') {
        leaves += 1;
      } else {
        leaves += item.rules.length;
      }
    }
    if (leaves > FLOW_LIMITS.MAX_CONDITION_LEAVES) {
      ctx.addIssue({
        code: 'custom',
        message: `At most ${FLOW_LIMITS.MAX_CONDITION_LEAVES} condition rules are allowed`,
      });
    }
    const bytes = pgJsonbByteLength(group);
    if (bytes > FLOW_LIMITS.MAX_CONDITIONS_BYTES) {
      ctx.addIssue({
        code: 'custom',
        message: `Conditions JSON exceeds ${FLOW_LIMITS.MAX_CONDITIONS_BYTES} bytes`,
      });
    }
  });
export type FlowConditions = z.infer<typeof zFlowConditions>;

export const zFlowStep = z.strictObject({
  id: z.string().regex(/^[a-z0-9_-]{1,40}$/),
  kind: z.enum(FLOW_STEP_KINDS),
  actionType: z.enum(FLOW_ALLOWED_ACTIONS),
  config: z.record(z.string(), z.unknown()).default({}),
  when: zFlowConditionLeaf.optional(),
  onAiUnavailable: z.enum(FLOW_AI_UNAVAILABLE_MODES).optional(),
});
export type FlowStep = z.infer<typeof zFlowStep>;

export const zFlowSteps = z
  .array(zFlowStep)
  .min(1)
  .max(FLOW_LIMITS.MAX_STEPS_PER_FLOW)
  .superRefine((steps, ctx) => {
    const ids = new Set<string>();
    for (let i = 0; i < steps.length; i += 1) {
      const step = steps[i]!;
      if (ids.has(step.id)) {
        ctx.addIssue({ code: 'custom', path: [i, 'id'], message: `Duplicate step id: ${step.id}` });
      }
      ids.add(step.id);
      const isAi = (FLOW_AI_ACTIONS as readonly string[]).includes(step.actionType);
      if (step.kind === 'ai' && !isAi) {
        ctx.addIssue({ code: 'custom', path: [i, 'actionType'], message: `AI step must use an ai.* action` });
      }
      if (step.kind === 'action' && isAi) {
        ctx.addIssue({ code: 'custom', path: [i, 'actionType'], message: `Action step cannot use an ai.* action` });
      }
    }
    const bytes = pgJsonbByteLength(steps);
    if (bytes > FLOW_LIMITS.MAX_STEPS_BYTES) {
      ctx.addIssue({ code: 'custom', message: `Steps JSON exceeds ${FLOW_LIMITS.MAX_STEPS_BYTES} bytes` });
    }
  });

export const FLOW_CRON_DEFAULT_HOUR = 8;

export type FlowTriggerConfigFieldSpec =
  | {
      readonly kind: 'integer';
      readonly key: string;
      readonly min: number;
      readonly max: number;
      readonly defaultValue?: number | undefined;
      readonly optional?: boolean | undefined;
    }
  | {
      readonly kind: 'enum';
      readonly key: string;
      readonly values: readonly string[];
      readonly defaultValue?: string | undefined;
      readonly optional?: boolean | undefined;
    };

export const FLOW_SCHEDULE_TRIGGER_CONFIG_SPECS: Readonly<
  Record<Exclude<FlowScheduleTriggerEvent, 'schedule.cron'>, readonly FlowTriggerConfigFieldSpec[]>
> = {
  'crm.deal.stale': [{ kind: 'integer', key: 'minStaleDays', min: 1, max: 365, defaultValue: 14 }],
  'sign.envelope.expiring_soon': [{ kind: 'integer', key: 'withinDays', min: 1, max: 30, defaultValue: 3 }],
  'sign.envelope.attention_needed': [{ kind: 'integer', key: 'lookbackDays', min: 1, max: 90, defaultValue: 14 }],
  'sign.obligation.renewal_due': [{ kind: 'integer', key: 'withinDays', min: 1, max: 30, defaultValue: 30 }],
  'sign.installment.due': [{ kind: 'integer', key: 'withinDays', min: 0, max: 30, defaultValue: 7 }],
  'sign.seal_cert.expiring_soon': [],
  'sign.scheduled_send.missed': [],
  'finance.invoice.overdue': [{ kind: 'integer', key: 'minOverdueDays', min: 1, max: 365, defaultValue: 7 }],
  'finance.payable.overdue': [{ kind: 'integer', key: 'minOverdueDays', min: 1, max: 365, defaultValue: 1 }],
  'finance.advance.overdue': [{ kind: 'integer', key: 'minOverdueDays', min: 31, max: 365, defaultValue: 31 }],
  'finance.bank.balance_mismatch': [],
  'finance.expense_budget.threshold_crossed': [
    { kind: 'enum', key: 'minThreshold', values: ['warning', 'over'], defaultValue: 'warning' },
  ],
  'finance.recurring_expense.due': [{ kind: 'integer', key: 'leadDays', min: 0, max: 14, defaultValue: 0 }],
  'finance.month_end.approaching': [
    { kind: 'integer', key: 'leadDays', min: 0, max: 15, defaultValue: 5 },
    { kind: 'integer', key: 'graceDaysAfter', min: 0, max: 15, defaultValue: 5 },
  ],
  'finance.tax_deadline.approaching': [{ kind: 'integer', key: 'horizonDays', min: 1, max: 14, defaultValue: 14 }],
  'finance.stock.low': [
    {
      kind: 'integer',
      key: 'leadDays',
      min: 1,
      max: STOCK_LEAD_DAYS_MAX,
      optional: true,
    },
  ],
  'finance.fx.revaluation_due': [
    { kind: 'integer', key: 'leadDays', min: 0, max: 15, defaultValue: 5 },
    { kind: 'integer', key: 'graceDaysAfter', min: 0, max: 15, defaultValue: 5 },
  ],
  'finance.depreciation.due': [
    { kind: 'integer', key: 'leadDays', min: 0, max: 15, defaultValue: 5 },
    { kind: 'integer', key: 'graceDaysAfter', min: 0, max: 15, defaultValue: 5 },
  ],
  'finance.recurring_sales.due': [
    { kind: 'integer', key: 'horizonDays', min: 1, max: 90, defaultValue: 14 },
  ],
  'finance.stock_lot.expiring_soon': [
    {
      kind: 'integer',
      key: 'warnDays',
      min: 1,
      max: STOCK_EXPIRY_WARN_DAYS_MAX,
      optional: true,
    },
  ],
  'finance.fct.unassessed_due': [],
  'finance.missing_invoices.detected': [],
  'finance.document_request.overdue': [],
  'finance.balance_confirmation.disputed_unhandled': [],
  'finance.einvoice_notice.pending_followup': [],
  'finance.misa_amis_push.attention_needed': [],
  'finance.bank_feed.sync_attention': [],
  'finance.einvoice_draft.stuck_or_failed': [],
  'finance.stock_count.draft_overdue': [],
  'finance.disbursement_batch.attention_needed': [],
  'hr.probation.ending_soon': [{ kind: 'integer', key: 'horizonDays', min: 0, max: 180, defaultValue: 60 }],
  'hr.contract.expiring_soon': [{ kind: 'integer', key: 'horizonDays', min: 0, max: 180, defaultValue: 30 }],
  'hr.journey.overdue': [
    { kind: 'integer', key: 'minDaysOverdue', min: 1, max: 89, defaultValue: 1 },
    { kind: 'enum', key: 'journeyKind', values: ['onboarding', 'exit'], optional: true },
  ],
  'hr.overtime.cap_warning': [],
  'hr.shift.staffing_gap': [],
  'hr.leave.carryover_expiring': [{ kind: 'integer', key: 'horizonDays', min: 1, max: 30, defaultValue: 30 }],
  'hr.compliance_doc.expiring_soon': [{ kind: 'integer', key: 'horizonDays', min: 1, max: 60, defaultValue: 30 }],
};

export function daysInCalendarMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

export function getDefaultFlowTriggerConfig(triggerEvent: FlowTriggerEvent): Record<string, unknown> {
  if (triggerEvent === 'schedule.cron') {
    return { hour: FLOW_CRON_DEFAULT_HOUR };
  }
  if (!(FLOW_SCHEDULE_TRIGGER_EVENTS as readonly string[]).includes(triggerEvent)) {
    return {};
  }
  const specs =
    FLOW_SCHEDULE_TRIGGER_CONFIG_SPECS[triggerEvent as Exclude<FlowScheduleTriggerEvent, 'schedule.cron'>];
  const out: Record<string, unknown> = {};
  for (const field of specs) {
    if (field.defaultValue !== undefined) {
      out[field.key] = field.defaultValue;
    }
  }
  return out;
}

const CRON_ALLOWED_KEYS = new Set(['hour', 'weekday', 'dayOfMonth']);

function isIntegerInRange(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max;
}

export type FlowTriggerConfigErrorCode =
  | 'cron_unknown_key'
  | 'cron_hour_required'
  | 'cron_mutually_exclusive'
  | 'cron_weekday_range'
  | 'cron_day_of_month_range'
  | 'schedule_unknown_key'
  | 'schedule_integer_range'
  | 'schedule_enum_invalid';

export interface FlowTriggerConfigError {
  readonly code: FlowTriggerConfigErrorCode;
  readonly message: string;
  readonly key?: string | undefined;
  readonly min?: number | undefined;
  readonly max?: number | undefined;
  readonly values?: string | undefined;
  readonly triggerEvent?: FlowTriggerEvent | undefined;
}

export function validateFlowTriggerConfigIssue(
  triggerEvent: FlowTriggerEvent,
  triggerConfig: Readonly<Record<string, unknown>>,
): FlowTriggerConfigError | null {
  if (!(FLOW_SCHEDULE_TRIGGER_EVENTS as readonly string[]).includes(triggerEvent)) {
    return null;
  }

  if (triggerEvent === 'schedule.cron') {
    for (const [key, value] of Object.entries(triggerConfig)) {
      if (value !== undefined && !CRON_ALLOWED_KEYS.has(key)) {
        return {
          code: 'cron_unknown_key',
          key,
          message: `Cấu hình lịch chạy định kỳ chứa trường không hợp lệ (${key}).`,
        };
      }
    }
    if (!isIntegerInRange(triggerConfig.hour, 0, 23)) {
      return {
        code: 'cron_hour_required',
        message: 'Lịch chạy định kỳ cần chọn giờ chạy hợp lệ (từ 0 đến 23 giờ).',
      };
    }
    const hasWeekday = triggerConfig.weekday !== undefined;
    const hasDayOfMonth = triggerConfig.dayOfMonth !== undefined;
    if (hasWeekday && hasDayOfMonth) {
      return {
        code: 'cron_mutually_exclusive',
        message:
          'Lịch chạy định kỳ chỉ chọn theo thứ trong tuần hoặc theo ngày trong tháng, không chọn đồng thời cả hai.',
      };
    }
    if (hasWeekday && !isIntegerInRange(triggerConfig.weekday, 0, 6)) {
      return {
        code: 'cron_weekday_range',
        message: 'Thứ trong tuần phải là số nguyên từ 0 (Chủ nhật) đến 6 (Thứ bảy).',
      };
    }
    if (hasDayOfMonth && !isIntegerInRange(triggerConfig.dayOfMonth, 1, 31)) {
      return {
        code: 'cron_day_of_month_range',
        message: 'Ngày trong tháng phải là số nguyên từ 1 đến 31.',
      };
    }
    return null;
  }

  const specs =
    FLOW_SCHEDULE_TRIGGER_CONFIG_SPECS[triggerEvent as Exclude<FlowScheduleTriggerEvent, 'schedule.cron'>];
  const byKey = new Map(specs.map((f) => [f.key, f]));
  for (const [key, value] of Object.entries(triggerConfig)) {
    if (value === undefined) continue;
    const spec = byKey.get(key);
    if (!spec) {
      return {
        code: 'schedule_unknown_key',
        key,
        triggerEvent,
        message: `Cấu hình kích hoạt chứa trường không hợp lệ (${key}) cho lịch ${triggerEvent}.`,
      };
    }
    if (spec.kind === 'integer') {
      if (!isIntegerInRange(value, spec.min, spec.max)) {
        return {
          code: 'schedule_integer_range',
          key,
          min: spec.min,
          max: spec.max,
          message: `Giá trị ${key} phải là số nguyên từ ${spec.min} đến ${spec.max}.`,
        };
      }
    } else if (typeof value !== 'string' || !spec.values.includes(value)) {
      return {
        code: 'schedule_enum_invalid',
        key,
        values: spec.values.join(', '),
        message: `Giá trị ${key} không hợp lệ (chỉ chấp nhận: ${spec.values.join(', ')}).`,
      };
    }
  }
  return null;
}

export function validateFlowTriggerConfig(
  triggerEvent: FlowTriggerEvent,
  triggerConfig: Readonly<Record<string, unknown>>,
): string | null {
  return validateFlowTriggerConfigIssue(triggerEvent, triggerConfig)?.message ?? null;
}

// Do NOT attach .default({}) inside .optional(): in Zod 4, $ZodOptional executes a defaulted inner
// schema when the key is absent, which turns omitted triggerConfig into {} and breaks partial updates.
const zTriggerConfigValue = z.record(z.string(), z.unknown()).superRefine((cfg, ctx) => {
  const bytes = pgJsonbByteLength(cfg);
  if (bytes > FLOW_LIMITS.MAX_TRIGGER_CONFIG_BYTES) {
    ctx.addIssue({ code: 'custom', message: `Trigger config exceeds ${FLOW_LIMITS.MAX_TRIGGER_CONFIG_BYTES} bytes` });
  }
});

const zTemplateKey = z
  .string()
  .regex(/^[a-z0-9_]{1,64}$/)
  .nullable()
  .optional();

function checkFlowTriggerCompatibility(
  val: { triggerType: FlowTriggerType; triggerEvent: FlowTriggerEvent },
  ctx: z.RefinementCtx,
): void {
  const isSchedule = (FLOW_SCHEDULE_TRIGGER_EVENTS as readonly string[]).includes(val.triggerEvent);
  if (val.triggerType === 'schedule' && !isSchedule) {
    ctx.addIssue({ code: 'custom', path: ['triggerEvent'], message: `Schedule flow requires a schedule trigger event` });
  }
  if (val.triggerType === 'event' && isSchedule) {
    ctx.addIssue({ code: 'custom', path: ['triggerEvent'], message: `Event flow requires an event trigger` });
  }
}

const zFlowCreateBase = z.strictObject({
  name: z.string().trim().min(1).max(120),
  description: z.string().trim().max(500).nullable().optional(),
  templateKey: zTemplateKey,
  triggerType: z.enum(FLOW_TRIGGER_TYPES),
  triggerEvent: z.enum(FLOW_TRIGGER_EVENTS),
  triggerConfig: zTriggerConfigValue.optional(),
  conditions: zFlowConditions.optional(),
  steps: zFlowSteps,
  legalEntityId: zId.nullable().optional(),
});

export const zFlowCreateInput = zFlowCreateBase.superRefine(checkFlowTriggerCompatibility);
export type FlowCreateInput = z.infer<typeof zFlowCreateInput>;

export const zFlowUpdateInput = z.strictObject({
  flowId: zId,
  name: z.string().trim().min(1).max(120).optional(),
  description: z.string().trim().max(500).nullable().optional(),
  triggerType: z.enum(FLOW_TRIGGER_TYPES).optional(),
  triggerEvent: z.enum(FLOW_TRIGGER_EVENTS).optional(),
  triggerConfig: zTriggerConfigValue.optional(),
  conditions: zFlowConditions.optional(),
  steps: zFlowSteps.optional(),
  legalEntityId: zId.nullable().optional(),
});
export type FlowUpdateInput = z.infer<typeof zFlowUpdateInput>;

export const zFlowIdInput = z.strictObject({
  flowId: zId,
});

export const zFlowPauseInput = z.strictObject({
  flowId: zId,
  reason: z.string().regex(/^[a-z0-9_]{1,64}$/).optional(),
});

export const zFlowListInput = z.strictObject({
  status: z.enum(FLOW_STATUSES).optional(),
  triggerEvent: z.enum(FLOW_TRIGGER_EVENTS).optional(),
  includeArchived: z.boolean().optional(),
  limit: z.number().int().min(1).max(100).optional(),
});

export const zFlowRunsListInput = z.strictObject({
  flowId: zId.optional(),
  status: z.enum(FLOW_RUN_STATUSES).optional(),
  limit: z.number().int().min(1).max(100).optional(),
});

export const zFlowDryRunInput = z.strictObject({
  flowId: zId.optional(),
  triggerType: z.enum(FLOW_TRIGGER_TYPES).optional(),
  triggerEvent: z.enum(FLOW_TRIGGER_EVENTS).optional(),
  triggerConfig: zTriggerConfigValue.optional(),
  conditions: zFlowConditions.optional(),
  legalEntityId: zId.nullable().optional(),
  limit: z.number().int().min(1).max(FLOW_LIMITS.DRY_RUN_LIMIT).optional(),
});

export const zFlowDispatchInput = z.strictObject({
  flowId: zId,
  triggerEventId: zId,
  triggerEventType: z.enum(FLOW_TRIGGER_EVENTS),
  rawPayload: z.record(z.string(), z.unknown()).default({}),
  triggerActorUserId: zId.nullable().optional(),
  idempotencyKey: z.string().min(1).max(160).optional(),
  resumeRunId: zId.optional(),
  deferAiSteps: z.boolean().optional(),
  deferOnConcurrencyCap: z.boolean().optional(),
});
export type FlowDispatchInput = z.infer<typeof zFlowDispatchInput>;

export const FLOW_TEMPLATE_CATEGORIES = [
  'sales_contracts',
  'finance_ar',
  'operations_hr',
  'customer_care',
] as const;
export type FlowTemplateCategory = (typeof FLOW_TEMPLATE_CATEGORIES)[number];

export const zFlowTemplatesListInput = z.strictObject({});

export const zFlowInstallTemplateInput = z.strictObject({
  templateKey: z.string().regex(/^[a-z0-9_]{1,64}$/),
  name: z.string().trim().min(1).max(120).optional(),
  locale: z.enum(['vi', 'en']).optional(),
  enable: z.boolean().default(true),
  legalEntityId: zId.nullable().optional(),
  overrides: z
    .strictObject({
      channelId: zId.optional(),
      projectId: zId.optional(),
      builtinKey: z.string().trim().min(1).max(64).optional(),
      stageId: zId.optional(),
      assigneeUserId: zId.nullable().optional(),
      assigneePositionId: zId.optional(),
    })
    .optional(),
});
export type FlowInstallTemplateInput = z.infer<typeof zFlowInstallTemplateInput>;

export const zFlowTemplateView = z.object({
  templateKey: z.string(),
  titleVi: z.string(),
  titleEn: z.string(),
  descriptionVi: z.string(),
  descriptionEn: z.string(),
  category: z.enum(FLOW_TEMPLATE_CATEGORIES),
  triggerType: z.enum(FLOW_TRIGGER_TYPES),
  triggerEvent: z.enum(FLOW_TRIGGER_EVENTS),
  requiredModules: z.array(z.string()),
  missingModules: z.array(z.string()),
  readyForOrg: z.boolean(),
  hasAiStep: z.boolean(),
  maxRisk: z.enum(FLOW_RISKS),
  autoActionCount: z.number().int(),
  proposalActionCount: z.number().int(),
  installedFlowIds: z.array(zId),
});
export type FlowTemplateView = z.infer<typeof zFlowTemplateView>;

export const zFlowView = z.object({
  id: zId,
  name: z.string(),
  description: z.string().nullable(),
  templateKey: z.string().nullable(),
  status: z.enum(FLOW_STATUSES),
  triggerType: z.enum(FLOW_TRIGGER_TYPES),
  triggerEvent: z.string(),
  triggerConfig: z.record(z.string(), z.unknown()),
  conditions: z.record(z.string(), z.unknown()),
  steps: z.array(zFlowStep),
  requiredModules: z.array(z.string()),
  maxRisk: z.enum(FLOW_RISKS),
  legalEntityId: zId.nullable(),
  pausedReason: z.string().nullable(),
  consecutiveFails: z.number().int(),
  version: z.number().int(),
  createdBy: zId,
  updatedBy: zId,
  enabledBy: zId.nullable(),
  enabledAt: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type FlowView = z.infer<typeof zFlowView>;

export const zFlowStepRunView = z.object({
  id: zId,
  runId: zId,
  stepIndex: z.number().int(),
  stepId: z.string(),
  stepKind: z.enum(FLOW_STEP_KINDS),
  actionType: z.string(),
  riskTier: z.enum(FLOW_RISKS),
  executionMode: z.enum(FLOW_STEP_EXECUTION_MODES),
  status: z.enum(FLOW_STEP_STATUSES),
  taintedOutput: z.boolean(),
  targetCommand: z.string().nullable(),
  proposalId: zId.nullable(),
  aiStepId: zId.nullable(),
  inputSummary: z.record(z.string(), z.unknown()),
  outputSummary: z.record(z.string(), z.unknown()),
  errorCode: z.string().nullable(),
  startedAt: z.string(),
  finishedAt: z.string().nullable(),
});
export type FlowStepRunView = z.infer<typeof zFlowStepRunView>;

export const zFlowRunView = z.object({
  id: zId,
  flowId: zId,
  flowVersion: z.number().int(),
  triggerEventId: zId,
  triggerEventType: z.string(),
  idempotencyKey: z.string(),
  causationRootEventId: zId,
  causationParentRunId: zId.nullable(),
  recursionDepth: z.number().int(),
  actingUserId: zId,
  nextStepIndex: z.number().int(),
  status: z.enum(FLOW_RUN_STATUSES),
  reasonCode: z.string().nullable(),
  aiTokensIn: z.number().int(),
  aiTokensOut: z.number().int(),
  startedAt: z.string(),
  updatedAt: z.string(),
  finishedAt: z.string().nullable(),
  steps: z.array(zFlowStepRunView).optional(),
});
export type FlowRunView = z.infer<typeof zFlowRunView>;

export const zFlowDryRunResult = z.object({
  triggerEvent: z.string(),
  checked: z.number().int(),
  matched: z.number().int(),
  samples: z.array(
    z.object({
      recordId: zId,
      matched: z.boolean(),
      summary: z.record(z.string(), z.unknown()),
    }),
  ),
});
export type FlowDryRunResult = z.infer<typeof zFlowDryRunResult>;

export const HR_FLOW_LIFECYCLE_KINDS = ['probation', 'contract'] as const;
export type HrFlowLifecycleKind = (typeof HR_FLOW_LIFECYCLE_KINDS)[number];

export const HR_PROBATION_DAYS_LEFT_BUCKETS = ['overdue', 'd7', 'd14', 'd30', 'd60'] as const;
export type HrProbationDaysLeftBucket = (typeof HR_PROBATION_DAYS_LEFT_BUCKETS)[number];

export const HR_CONTRACT_DAYS_LEFT_BUCKETS = ['overdue', 'd7', 'd15', 'd30'] as const;
export type HrContractDaysLeftBucket = (typeof HR_CONTRACT_DAYS_LEFT_BUCKETS)[number];

export const zHrFlowLifecycleCandidatesInput = z.strictObject({
  kind: z.enum(HR_FLOW_LIFECYCLE_KINDS),
  legalEntityId: zId.nullable().optional(),
  horizonDays: z.number().int().min(0).max(180).optional(),
  limit: z.number().int().min(1).max(100).default(25),
});
export type HrFlowLifecycleCandidatesInput = z.input<typeof zHrFlowLifecycleCandidatesInput>;

// Strictly non-PII candidate projection for Ludy Flows HR lifecycle triggers (#13754).
// Contains IDs, legal_entity_id, dates, days-left bucket, and Art. 20(2) term sequence ONLY
// (zero names, zero salary, zero CCCD, zero BHXH, zero bank account numbers).
export const zHrFlowLifecycleCandidate = z.strictObject({
  employeeId: zId,
  employmentId: zId,
  legalEntityId: zId,
  effectiveFrom: z.string(),
  dueDate: z.string(),
  daysLeft: z.number().int(),
  daysLeftBucket: z.union([
    z.enum(HR_PROBATION_DAYS_LEFT_BUCKETS),
    z.enum(HR_CONTRACT_DAYS_LEFT_BUCKETS),
  ]),
  contractType: z.enum(['indefinite', 'fixed_term', 'none']),
  termMonths: z.number().int().nullable(),
  fixedTermSequence: z.number().int().nullable(),
  consecutiveFixedTermCount: z.number().int(),
  latestProbationDecision: z.enum(['pass', 'extend', 'terminate']).nullable(),
  art20CapReached: z.boolean(),
});
export type HrFlowLifecycleCandidate = z.infer<typeof zHrFlowLifecycleCandidate>;

export const HR_JOURNEY_OVERDUE_BUCKETS = ['d1', 'd7', 'd14'] as const;
export type HrJourneyOverdueBucket = (typeof HR_JOURNEY_OVERDUE_BUCKETS)[number];

export const zHrFlowOverdueJourneyCandidatesInput = z.strictObject({
  asOfDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  legalEntityId: zId.nullable().optional(),
  minDaysOverdue: z.number().int().min(1).max(89).default(1),
  journeyKind: z.enum(HR_JOURNEY_KINDS).nullable().optional(),
  journeyItemId: zId.nullable().optional(),
  excludeRunKeys: z.array(z.string().max(180)).max(2000).optional(),
  afterDueOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
  afterItemId: zId.nullable().optional(),
  limit: z.number().int().min(1).max(100).default(25),
});
export type HrFlowOverdueJourneyCandidatesInput = z.input<typeof zHrFlowOverdueJourneyCandidatesInput>;

// Strictly non-PII candidate projection for Ludy Flows hr.journey.overdue trigger (#14048).
// Contains non-sensitive item metadata ONLY (zero title, description, employeeId, names, salary, CCCD, or BHXH).
export const zHrFlowOverdueJourneyCandidate = z.strictObject({
  journeyItemId: zId,
  legalEntityId: zId,
  journeyKind: z.enum(HR_JOURNEY_KINDS),
  milestone: z.enum(HR_JOURNEY_MILESTONES),
  ownerRole: z.enum(HR_JOURNEY_OWNER_ROLES),
  dueOn: z.string(),
  daysOverdue: z.number().int().min(1),
  bucket: z.enum(HR_JOURNEY_OVERDUE_BUCKETS),
});
export type HrFlowOverdueJourneyCandidate = z.infer<typeof zHrFlowOverdueJourneyCandidate>;

export const HR_OVERTIME_CAP_BUCKETS = ['near', 'over'] as const;
export type HrOvertimeCapBucket = (typeof HR_OVERTIME_CAP_BUCKETS)[number];

export const zHrFlowOvertimeCapWarningsInput = z.strictObject({
  asOfDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  legalEntityId: zId.nullable().optional(),
});
export type HrFlowOvertimeCapWarningsInput = z.input<typeof zHrFlowOvertimeCapWarningsInput>;

// Strictly non-PII aggregate projection for Ludy Flows hr.overtime.cap_warning trigger (#14064).
// Contains per-entity period counts ONLY (zero employee names, UUIDs, CCCDs, salaries, or individual OT rows).
export const zHrFlowOvertimeCapWarning = z.strictObject({
  legalEntityId: zId,
  periodMonth: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/),
  annualCapHours: zHrOvertimeAnnualCapHours,
  nearMonthlyCount: z.number().int().min(0),
  overMonthlyCount: z.number().int().min(0),
  nearAnnualCount: z.number().int().min(0),
  overAnnualCount: z.number().int().min(0),
  overDaily12hCount: z.number().int().min(0),
  bucket: z.enum(HR_OVERTIME_CAP_BUCKETS),
});
export type HrFlowOvertimeCapWarning = z.infer<typeof zHrFlowOvertimeCapWarning>;

export const HR_SHIFT_STAFFING_GAP_BUCKETS = ['warn', 'critical'] as const;
export type HrShiftStaffingGapBucket = (typeof HR_SHIFT_STAFFING_GAP_BUCKETS)[number];

export const zHrFlowShiftStaffingGapsInput = z.strictObject({
  dateFrom: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  dateTo: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  legalEntityId: zId.nullable().optional(),
});
export type HrFlowShiftStaffingGapsInput = z.input<typeof zHrFlowShiftStaffingGapsInput>;

// Strictly non-PII aggregate projection for Ludy Flows hr.shift.staffing_gap trigger (#14191).
// Contains per-entity aggregate counts ONLY (zero employee IDs, candidate names, branch/department names, or PII).
export const zHrFlowShiftStaffingGap = z.strictObject({
  legalEntityId: zId,
  dateFrom: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  dateTo: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  criticalCount: z.number().int().min(0),
  warnCount: z.number().int().min(0),
  totalGaps: z.number().int().min(0),
  bucket: z.enum(HR_SHIFT_STAFFING_GAP_BUCKETS),
});
export type HrFlowShiftStaffingGap = z.infer<typeof zHrFlowShiftStaffingGap>;

export const HR_LEAVE_CARRYOVER_EXPIRY_BUCKETS = ['d30', 'd14', 'd7', 'overdue'] as const;
export type HrLeaveCarryoverExpiryBucket = (typeof HR_LEAVE_CARRYOVER_EXPIRY_BUCKETS)[number];

export const zHrFlowLeaveCarryoverExpiringInput = z.strictObject({
  asOfDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  horizonDays: z.number().int().min(1).max(30).optional().default(30),
  legalEntityId: zId.nullable().optional(),
  toYear: z.number().int().min(2000).max(2101).nullable().optional(),
});
export type HrFlowLeaveCarryoverExpiringInput = z.input<typeof zHrFlowLeaveCarryoverExpiringInput>;

// Strictly non-PII aggregate projection for Ludy Flows hr.leave.carryover_expiring trigger (#14248).
// Contains per-(legalEntityId, toYear) aggregate counts, earliest expiry date, and bucket ONLY
// (zero employee names, zero employee UUIDs, zero salaries, and zero raw individual day balances).
export const zHrFlowLeaveCarryoverExpiring = z.strictObject({
  legalEntityId: zId,
  toYear: z.number().int().min(2000).max(2101),
  expiringSoonCount: z.number().int().min(0),
  expiredUnprocessedCount: z.number().int().min(0),
  totalAtRiskCount: z.number().int().min(0),
  earliestExpiryOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  bucket: z.enum(HR_LEAVE_CARRYOVER_EXPIRY_BUCKETS),
});
export type HrFlowLeaveCarryoverExpiring = z.infer<typeof zHrFlowLeaveCarryoverExpiring>;

export const HR_COMPLIANCE_DOC_EXPIRY_BUCKETS = [
  'missing_mandatory',
  'expiring_soon',
  'expired',
] as const;
export type HrComplianceDocExpiryBucket = (typeof HR_COMPLIANCE_DOC_EXPIRY_BUCKETS)[number];

export const zHrFlowComplianceDocExpiringInput = z.strictObject({
  asOfDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  horizonDays: z.number().int().min(1).max(60).optional().default(30),
  legalEntityId: zId.nullable().optional(),
});
export type HrFlowComplianceDocExpiringInput = z.input<typeof zHrFlowComplianceDocExpiringInput>;

// Strictly non-PII aggregate projection for Ludy Flows hr.compliance_doc.expiring_soon trigger (#14274).
// Contains per-legalEntityId aggregate counts, bucket, and opaque key-only stateDigest ONLY
// (zero employee names, zero employee UUIDs, zero CCCDs, zero certificate numbers, and zero file names or IDs).
// stateDigest is never exposed in FLOW_TRIGGER_SPECS, run payloads, LLM prompts, or UI.
export const zHrFlowComplianceDocExpiring = z.strictObject({
  legalEntityId: zId,
  expiredCertCount: z.number().int().min(0),
  expiringCertCount: z.number().int().min(0),
  expiredDocCount: z.number().int().min(0),
  expiringDocCount: z.number().int().min(0),
  missingMandatoryDocCount: z.number().int().min(0),
  bucket: z.enum(HR_COMPLIANCE_DOC_EXPIRY_BUCKETS),
  stateDigest: z.string().regex(/^[0-9a-f]{24}$/),
});
export type HrFlowComplianceDocExpiring = z.infer<typeof zHrFlowComplianceDocExpiring>;

const zIdempotencyKey = z.string().min(1).max(128).optional();

const zFlowCreateRpcInput = zFlowCreateBase
  .extend({ idempotencyKey: zIdempotencyKey })
  .superRefine(checkFlowTriggerCompatibility);

export const automationFlowsContract = {
  list: oc.input(zFlowListInput).output(z.array(zFlowView)),
  get: oc.input(zFlowIdInput).output(zFlowView),
  create: oc.input(zFlowCreateRpcInput).output(zFlowView),
  update: oc.input(zFlowUpdateInput.extend({ idempotencyKey: zIdempotencyKey })).output(zFlowView),
  enable: oc.input(zFlowIdInput.extend({ idempotencyKey: zIdempotencyKey })).output(zFlowView),
  pause: oc.input(zFlowPauseInput.extend({ idempotencyKey: zIdempotencyKey })).output(zFlowView),
  archive: oc.input(zFlowIdInput.extend({ idempotencyKey: zIdempotencyKey })).output(zFlowView),
  runsList: oc.input(zFlowRunsListInput).output(z.array(zFlowRunView)),
  dryRun: oc.input(zFlowDryRunInput).output(zFlowDryRunResult),
  templatesList: oc.input(zFlowTemplatesListInput).output(z.array(zFlowTemplateView)),
  installTemplate: oc.input(zFlowInstallTemplateInput.extend({ idempotencyKey: zIdempotencyKey })).output(zFlowView),
};
