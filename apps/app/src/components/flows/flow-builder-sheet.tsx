// SPDX-License-Identifier: AGPL-3.0-only
// Linear Visual Step Builder Sheet (Trigger -> Safe Conditions DSL -> Ordered Steps 1..8) with inline Dry-Run preview (#13542, Refs #13365).
import { useQuery } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import {
  BUILTIN_PROJECT_TEMPLATE_KEYS,
  FLOW_AI_ACTIONS,
  FLOW_AI_UNAVAILABLE_MODES,
  FLOW_AUTO_RUN_ACTIONS,
  FLOW_EVENT_TRIGGER_EVENTS,
  FLOW_LIMITS,
  FLOW_SCHEDULE_TRIGGER_CONFIG_SPECS,
  FLOW_SCHEDULE_TRIGGER_EVENTS,
  getDefaultFlowTriggerConfig,
  validateFlowTriggerConfig,
  validateFlowTriggerConfigIssue,
  zBuiltinProjectTemplateKey,
  type FlowAiUnavailableMode,
  type FlowAllowedAction,
  type FlowConditionLeaf,
  type FlowConditionOp,
  type FlowConditions,
  type FlowCreateInput,
  type FlowDryRunResult,
  type FlowScheduleTriggerEvent,
  type FlowStep,
  type FlowTriggerConfigError,
  type FlowTriggerConfigFieldSpec,
  type FlowTriggerEvent,
  type FlowTriggerType,
  type FlowUpdateInput,
  type FlowView,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOptGroup, NativeSelectOption } from '@ludy/ui/components/native-select';
import { Sheet, SheetBody, SheetContent, SheetDescription, SheetFooter, SheetHeader, SheetTitle } from '@ludy/ui/components/sheet';
import { Textarea } from '@ludy/ui/components/textarea';
import { ErrorText, Field, type FieldControl } from '../ui.tsx';
import { client, errorMessage, orpc } from '../../lib/api.ts';
import { installedModules, useModulesVersion } from '../../lib/org-modules.ts';
import {
  BUILDER_EXECUTABLE_PROPOSAL_ACTIONS,
  FLOW_ACTION_CATALOG,
  FLOW_TRIGGER_CATALOG,
  extractFlatConditionRules,
  flowI18nKey,
  getAllowedOpsForFieldKind,
  type NestedConditionGroup,
} from './flow-catalog.ts';
import { FlowDryRunPanel } from './flow-dry-run-panel.tsx';

export interface BuilderInitialState {
  readonly mode: 'create' | 'edit';
  readonly flowId?: string | undefined;
  readonly name: string;
  readonly description: string;
  readonly templateKey: string | null;
  readonly triggerType: FlowTriggerType;
  readonly triggerEvent: FlowTriggerEvent;
  readonly triggerConfig: Record<string, unknown>;
  readonly conditions: {
    combinator: 'and' | 'or';
    rules: FlowConditionLeaf[];
    nestedGroups: NestedConditionGroup[];
  };
  readonly steps: FlowStep[];
  readonly legalEntityId: string | null;
}

export function buildEmptyInitialState(): BuilderInitialState {
  return {
    mode: 'create',
    name: '',
    description: '',
    templateKey: null,
    triggerType: 'event',
    triggerEvent: 'crm.deal.won',
    triggerConfig: {},
    conditions: { combinator: 'and', rules: [], nestedGroups: [] },
    steps: [
      {
        id: 'step_1',
        kind: 'action',
        actionType: 'kernel.flow.create_task',
        config: { title: '' },
      },
    ],
    legalEntityId: null,
  };
}

export function buildInitialStateFromFlow(flow: FlowView): BuilderInitialState {
  const triggerEvent = (
    flow.triggerEvent in FLOW_TRIGGER_CATALOG ? flow.triggerEvent : 'crm.deal.won'
  ) as FlowTriggerEvent;
  return {
    mode: 'edit',
    flowId: flow.id,
    name: flow.name,
    description: flow.description ?? '',
    templateKey: flow.templateKey,
    triggerType: flow.triggerType,
    triggerEvent,
    triggerConfig: { ...flow.triggerConfig },
    conditions: extractFlatConditionRules(flow.conditions),
    steps:
      flow.steps.length > 0
        ? flow.steps.map((s) => ({ ...s, config: { ...s.config } }))
        : buildEmptyInitialState().steps,
    legalEntityId: flow.legalEntityId,
  };
}

export function canonicalizeTriggerConfig(cfg: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(cfg).sort()) {
    const val = cfg[key];
    if (val !== undefined) out[key] = val;
  }
  return out;
}

const CRON_WEEKDAY_ORDER = [1, 2, 3, 4, 5, 6, 0] as const;

const LINKED_THRESHOLD_CONDITION: Readonly<
  Partial<
    Record<
      FlowScheduleTriggerEvent,
      { configKey: string; field: string; op: FlowConditionOp; defaultValue: number }
    >
  >
> = {
  'finance.invoice.overdue': {
    configKey: 'minOverdueDays',
    field: 'invoice.overdueDays',
    op: 'gte',
    defaultValue: 7,
  },
  'crm.deal.stale': {
    configKey: 'minStaleDays',
    field: 'deal.staleDays',
    op: 'gte',
    defaultValue: 14,
  },
  'hr.probation.ending_soon': {
    configKey: 'horizonDays',
    field: 'probation.daysLeft',
    op: 'lte',
    defaultValue: 60,
  },
  'hr.contract.expiring_soon': {
    configKey: 'horizonDays',
    field: 'contract.daysLeft',
    op: 'lte',
    defaultValue: 30,
  },
};

function formatHourOption(hour: number): string {
  return `${String(hour).padStart(2, '0')}:00`;
}

export function TriggerConfigFields({
  triggerEvent,
  triggerConfig,
  onChange,
}: {
  triggerEvent: FlowTriggerEvent;
  triggerConfig: Readonly<Record<string, unknown>>;
  onChange: (next: Record<string, unknown>, changedField?: { key: string; prev: unknown; next: unknown }) => void;
}) {
  const t = useTranslations('aiFlowsPage');
  if (!(FLOW_SCHEDULE_TRIGGER_EVENTS as readonly string[]).includes(triggerEvent)) {
    return null;
  }

  if (triggerEvent === 'schedule.cron') {
    const hasDayOfMonth = typeof triggerConfig.dayOfMonth === 'number';
    const hasWeekday = typeof triggerConfig.weekday === 'number';
    const frequency: 'daily' | 'weekly' | 'monthly' = hasDayOfMonth
      ? 'monthly'
      : hasWeekday
        ? 'weekly'
        : 'daily';
    const hourValue = typeof triggerConfig.hour === 'number' ? String(triggerConfig.hour) : '';
    const weekdayValue = typeof triggerConfig.weekday === 'number' ? String(triggerConfig.weekday) : '1';
    const dayOfMonthValue =
      typeof triggerConfig.dayOfMonth === 'number' ? String(triggerConfig.dayOfMonth) : '1';
    const showShortMonthHint =
      frequency === 'monthly' &&
      typeof triggerConfig.dayOfMonth === 'number' &&
      triggerConfig.dayOfMonth >= 29;

    const handleFrequencyChange = (nextFreq: 'daily' | 'weekly' | 'monthly') => {
      const next: Record<string, unknown> = {};
      if (triggerConfig.hour !== undefined) next.hour = triggerConfig.hour;
      if (nextFreq === 'weekly') {
        next.weekday = typeof triggerConfig.weekday === 'number' ? triggerConfig.weekday : 1;
      } else if (nextFreq === 'monthly') {
        next.dayOfMonth = typeof triggerConfig.dayOfMonth === 'number' ? triggerConfig.dayOfMonth : 1;
      }
      onChange(next);
    };

    const handleHourChange = (raw: string) => {
      const next: Record<string, unknown> = {};
      if (raw !== '') {
        next.hour = Number(raw);
      }
      if (frequency === 'weekly') {
        next.weekday = typeof triggerConfig.weekday === 'number' ? triggerConfig.weekday : 1;
      } else if (frequency === 'monthly') {
        next.dayOfMonth = typeof triggerConfig.dayOfMonth === 'number' ? triggerConfig.dayOfMonth : 1;
      }
      onChange(next);
    };

    return (
      <div className="space-y-2" data-testid="builder-cron-config">
        <div className="grid gap-3 sm:grid-cols-3">
          <Field id="flow-cron-frequency" label={t('builder.scheduleConfig.cronFrequencyLabel')}>
            {(ctrl) => (
              <NativeSelect
                {...ctrl}
                className="w-full max-md:min-h-11"
                data-testid="builder-cron-frequency"
                value={frequency}
                onChange={(e) =>
                  handleFrequencyChange(e.target.value as 'daily' | 'weekly' | 'monthly')
                }
              >
                <NativeSelectOption value="daily">
                  {t('builder.scheduleConfig.cronFrequencyDaily')}
                </NativeSelectOption>
                <NativeSelectOption value="weekly">
                  {t('builder.scheduleConfig.cronFrequencyWeekly')}
                </NativeSelectOption>
                <NativeSelectOption value="monthly">
                  {t('builder.scheduleConfig.cronFrequencyMonthly')}
                </NativeSelectOption>
              </NativeSelect>
            )}
          </Field>
          <Field id="flow-cron-hour" label={t('builder.scheduleConfig.cronHourLabel')}>
            {(ctrl) => (
              <NativeSelect
                {...ctrl}
                className="w-full max-md:min-h-11"
                data-testid="builder-cron-hour"
                value={hourValue}
                onChange={(e) => handleHourChange(e.target.value)}
              >
                <NativeSelectOption value="">
                  {t('builder.scheduleConfig.cronHourPlaceholder')}
                </NativeSelectOption>
                {Array.from({ length: 24 }, (_, h) => (
                  <NativeSelectOption key={h} value={String(h)}>
                    {formatHourOption(h)}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            )}
          </Field>
          {frequency === 'weekly' && (
            <Field id="flow-cron-weekday" label={t('builder.scheduleConfig.cronWeekdayLabel')}>
              {(ctrl) => (
                <NativeSelect
                  {...ctrl}
                  className="w-full max-md:min-h-11"
                  data-testid="builder-cron-weekday"
                  value={weekdayValue}
                  onChange={(e) =>
                    onChange({
                      ...(triggerConfig.hour !== undefined ? { hour: triggerConfig.hour } : {}),
                      weekday: Number(e.target.value),
                    })
                  }
                >
                  {CRON_WEEKDAY_ORDER.map((day) => (
                    <NativeSelectOption key={day} value={String(day)}>
                      {t(`builder.scheduleConfig.weekdays.${day}` as never)}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              )}
            </Field>
          )}
          {frequency === 'monthly' && (
            <Field id="flow-cron-day" label={t('builder.scheduleConfig.cronDayOfMonthLabel')}>
              {(ctrl) => (
                <NativeSelect
                  {...ctrl}
                  className="w-full max-md:min-h-11"
                  data-testid="builder-cron-day"
                  value={dayOfMonthValue}
                  onChange={(e) =>
                    onChange({
                      ...(triggerConfig.hour !== undefined ? { hour: triggerConfig.hour } : {}),
                      dayOfMonth: Number(e.target.value),
                    })
                  }
                >
                  {Array.from({ length: 31 }, (_, i) => i + 1).map((day) => (
                    <NativeSelectOption key={day} value={String(day)}>
                      {day}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              )}
            </Field>
          )}
        </div>
        {showShortMonthHint && (
          <p className="text-xs text-muted-foreground" data-testid="builder-cron-short-month-hint">
            {t('builder.scheduleConfig.cronShortMonthHint')}
          </p>
        )}
      </div>
    );
  }

  const specs: readonly FlowTriggerConfigFieldSpec[] =
    FLOW_SCHEDULE_TRIGGER_CONFIG_SPECS[
      triggerEvent as Exclude<FlowScheduleTriggerEvent, 'schedule.cron'>
    ];
  if (specs.length === 0) return null;

  return (
    <div className="grid gap-3 sm:grid-cols-2" data-testid="builder-schedule-threshold-config">
      {specs.map((spec) => {
        const hasOwn = Object.prototype.hasOwnProperty.call(triggerConfig, spec.key);
        const rawValue = hasOwn ? triggerConfig[spec.key] : spec.defaultValue;
        const label = t(`builder.scheduleConfig.fields.${spec.key}` as never);
        const fieldId = `flow-trigger-cfg-${spec.key}`;

        if (spec.kind === 'integer') {
          const displayValue = rawValue === undefined ? '' : String(rawValue);
          return (
            <Field
              key={spec.key}
              id={fieldId}
              label={label}
              hint={
                spec.optional && spec.defaultValue === undefined
                  ? t('builder.scheduleConfig.optionalOrgDefaultHint', {
                      min: spec.min,
                      max: spec.max,
                    })
                  : t('builder.scheduleConfig.dayRangeHint', { min: spec.min, max: spec.max })
              }
            >
              {(ctrl) => (
                <Input
                  {...ctrl}
                  type="number"
                  step={1}
                  min={spec.min}
                  max={spec.max}
                  className="w-full max-md:min-h-11"
                  data-testid={`builder-trigger-config-${spec.key}`}
                  value={displayValue}
                  placeholder={
                    spec.defaultValue !== undefined
                      ? String(spec.defaultValue)
                      : t('builder.scheduleConfig.orgDefaultPlaceholder')
                  }
                  onChange={(e) => {
                    const trimmed = e.target.value.trim();
                    const nextVal: unknown =
                      trimmed === ''
                        ? undefined
                        : /^-?\d+$/.test(trimmed)
                          ? Number(trimmed)
                          : trimmed;
                    onChange(
                      { ...triggerConfig, [spec.key]: nextVal },
                      { key: spec.key, prev: rawValue, next: nextVal },
                    );
                  }}
                />
              )}
            </Field>
          );
        }

        const selectValue = typeof rawValue === 'string' ? rawValue : (spec.defaultValue ?? '');
        return (
          <Field key={spec.key} id={fieldId} label={label}>
            {(ctrl) => (
              <NativeSelect
                {...ctrl}
                className="w-full max-md:min-h-11"
                data-testid={`builder-trigger-config-${spec.key}`}
                value={selectValue}
                onChange={(e) => {
                  const val = e.target.value;
                  const nextVal: unknown = val === '' && spec.optional ? undefined : val;
                  const next: Record<string, unknown> = { ...triggerConfig };
                  if (nextVal === undefined) {
                    delete next[spec.key];
                  } else {
                    next[spec.key] = nextVal;
                  }
                  onChange(next, { key: spec.key, prev: rawValue, next: nextVal });
                }}
              >
                {spec.optional && (
                  <NativeSelectOption value="">
                    {t(`builder.scheduleConfig.${spec.key}Options.all` as never)}
                  </NativeSelectOption>
                )}
                {spec.values.map((val) => (
                  <NativeSelectOption key={val} value={val}>
                    {t(`builder.scheduleConfig.${spec.key}Options.${val}` as never)}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            )}
          </Field>
        );
      })}
    </div>
  );
}

interface ConditionDraft {
  field: string;
  op: FlowConditionOp;
  valueText: string;
}

function toConditionDrafts(rules: readonly FlowConditionLeaf[]): ConditionDraft[] {
  return rules.map((r) => ({
    field: r.field,
    op: r.op,
    valueText: r.value === undefined ? '' : Array.isArray(r.value) ? r.value.join(', ') : String(r.value),
  }));
}

function parseConditionDrafts(
  triggerEvent: FlowTriggerEvent,
  combinator: 'and' | 'or',
  drafts: readonly ConditionDraft[],
  preservedNestedGroups: readonly NestedConditionGroup[],
):
  | { ok: true; conditions: FlowConditions }
  | { ok: false; errorKey: 'invalidDecimal' | 'invalidNumber' | 'invalidList' | 'invalidString' } {
  const triggerMeta = FLOW_TRIGGER_CATALOG[triggerEvent];
  const fieldKindMap = new Map(triggerMeta.fields.map((f) => [f.key, f.kind]));
  const rules: Array<FlowConditionLeaf | { kind: 'group'; combinator: 'and' | 'or'; rules: FlowConditionLeaf[] }> = [];

  for (const draft of drafts) {
    const kind = fieldKindMap.get(draft.field);
    if (!kind) continue;
    if (draft.op === 'is_set' || draft.op === 'is_empty') {
      rules.push({ kind: 'rule', field: draft.field, op: draft.op });
      continue;
    }
    const trimmed = draft.valueText.trim();
    if (draft.op === 'in' || draft.op === 'not_in') {
      const rawItems = trimmed
        .split(',')
        .map((part) => part.trim())
        .filter((part) => part.length > 0);
      if (rawItems.length === 0 || rawItems.length > FLOW_LIMITS.MAX_IN_LIST_ITEMS) {
        return { ok: false, errorKey: 'invalidList' };
      }
      if (kind === 'decimal') {
        if (rawItems.some((item) => !/^-?\d+(\.\d+)?$/.test(item))) {
          return { ok: false, errorKey: 'invalidDecimal' };
        }
        rules.push({ kind: 'rule', field: draft.field, op: draft.op, value: rawItems });
      } else if (kind === 'number') {
        const nums: number[] = [];
        for (const item of rawItems) {
          if (!/^-?\d+(\.\d+)?$/.test(item)) return { ok: false, errorKey: 'invalidNumber' };
          const n = Number(item);
          if (!Number.isFinite(n)) return { ok: false, errorKey: 'invalidNumber' };
          nums.push(n);
        }
        rules.push({ kind: 'rule', field: draft.field, op: draft.op, value: nums });
      } else {
        rules.push({ kind: 'rule', field: draft.field, op: draft.op, value: rawItems });
      }
      continue;
    }
    if (kind === 'decimal') {
      if (!/^-?\d+(\.\d+)?$/.test(trimmed)) return { ok: false, errorKey: 'invalidDecimal' };
      rules.push({ kind: 'rule', field: draft.field, op: draft.op, value: trimmed });
    } else if (kind === 'number') {
      if (!/^-?\d+(\.\d+)?$/.test(trimmed)) return { ok: false, errorKey: 'invalidNumber' };
      const parsed = Number(trimmed);
      if (!Number.isFinite(parsed)) return { ok: false, errorKey: 'invalidNumber' };
      rules.push({ kind: 'rule', field: draft.field, op: draft.op, value: parsed });
    } else if (kind === 'boolean') {
      rules.push({ kind: 'rule', field: draft.field, op: draft.op, value: trimmed !== 'false' });
    } else {
      if (trimmed.length === 0) return { ok: false, errorKey: 'invalidString' };
      rules.push({ kind: 'rule', field: draft.field, op: draft.op, value: trimmed });
    }
  }
  for (const grp of preservedNestedGroups) {
    rules.push({
      kind: 'group',
      combinator: grp.combinator,
      rules: [...grp.rules],
    });
  }
  return { ok: true, conditions: { combinator, rules } };
}

function readProposalPayload(config: Record<string, unknown>): Record<string, unknown> {
  if (config.payload && typeof config.payload === 'object' && !Array.isArray(config.payload)) {
    return config.payload as Record<string, unknown>;
  }
  const rest: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(config)) {
    if (k !== 'title' && k !== 'legalEntityId' && k !== 'payload') rest[k] = v;
  }
  return rest;
}

function buildProposalConfig(
  current: Record<string, unknown>,
  payloadPatch: Record<string, unknown>,
  nextTitle?: string,
): Record<string, unknown> {
  const payload: Record<string, unknown> = { ...readProposalPayload(current) };
  for (const [k, v] of Object.entries(payloadPatch)) {
    if (v === undefined) delete payload[k];
    else payload[k] = v;
  }
  const rawTitle = nextTitle !== undefined ? nextTitle : typeof current.title === 'string' ? current.title : undefined;
  const legalEntityId = typeof current.legalEntityId === 'string' ? current.legalEntityId : undefined;
  return {
    ...(rawTitle !== undefined ? { title: rawTitle } : {}),
    ...(legalEntityId !== undefined ? { legalEntityId } : {}),
    payload,
  };
}

const UUID_ONLY_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TRIGGER_TOKEN_RE = /^\{\{\s*trigger\.([a-zA-Z0-9_.]+)\s*\}\}$/;
const STEP_TOKEN_RE = /^\{\{\s*steps\.([a-zA-Z0-9_-]+)\.([a-zA-Z0-9_.]+)\s*\}\}$/;
const INLINE_TOKEN_RE = /\{\{([^{}]*)\}\}/g;
const LOCAL_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function nonEmptyStr(val: unknown): boolean {
  return typeof val === 'string' && val.trim().length > 0;
}

function validDateOrTimestamp(val: unknown): boolean {
  if (typeof val !== 'string') return false;
  const trimmed = val.trim();
  if (trimmed.length === 0) return false;
  return LOCAL_DATE_RE.test(trimmed) || !Number.isNaN(Date.parse(trimmed));
}

function triggerFieldSet(triggerEvent: FlowTriggerEvent | undefined): Set<string> | null {
  if (!triggerEvent) return null;
  const meta = FLOW_TRIGGER_CATALOG[triggerEvent];
  return meta ? new Set(meta.fields.map((f) => f.key)) : null;
}

function uuidOrCompatibleToken(
  val: unknown,
  triggerEvent?: FlowTriggerEvent,
  priorStepIds?: ReadonlySet<string>,
): boolean {
  if (typeof val !== 'string') return false;
  const trimmed = val.trim();
  if (UUID_ONLY_RE.test(trimmed)) return true;
  const triggerMatch = TRIGGER_TOKEN_RE.exec(trimmed);
  if (triggerMatch) {
    const allowed = triggerFieldSet(triggerEvent);
    if (!allowed) return true;
    return allowed.has(triggerMatch[1]!);
  }
  const stepMatch = STEP_TOKEN_RE.exec(trimmed);
  if (stepMatch) {
    if (!priorStepIds) return true;
    return priorStepIds.has(stepMatch[1]!);
  }
  return false;
}

function allInlineTokensValid(
  val: unknown,
  triggerEvent?: FlowTriggerEvent,
  priorStepIds?: ReadonlySet<string>,
): boolean {
  if (typeof val !== 'string' || !val.includes('{{')) return true;
  const allowedTriggerFields = triggerFieldSet(triggerEvent);
  for (const match of val.matchAll(INLINE_TOKEN_RE)) {
    const token = match[1]!.trim();
    if (token.startsWith('trigger.')) {
      const field = token.slice('trigger.'.length);
      if (field.length === 0) return false;
      if (allowedTriggerFields && !allowedTriggerFields.has(field)) return false;
    } else if (token.startsWith('steps.')) {
      const rest = token.slice('steps.'.length);
      const dot = rest.indexOf('.');
      if (dot <= 0 || dot === rest.length - 1) return false;
      const stepId = rest.slice(0, dot);
      if (priorStepIds && !priorStepIds.has(stepId)) return false;
    } else {
      return false;
    }
  }
  return true;
}

function uuidOnlyStr(val: unknown): boolean {
  return typeof val === 'string' && UUID_ONLY_RE.test(val.trim());
}

export function validateStepConfig(
  step: FlowStep,
  triggerEvent?: FlowTriggerEvent,
  priorStepIds?: ReadonlySet<string>,
): boolean {
  const cfg = step.config;
  const proposalPayload = FLOW_ACTION_CATALOG[step.actionType]?.mode === 'proposal' ? readProposalPayload(cfg) : null;
  for (const textField of [cfg.title, cfg.description, cfg.name, cfg.body, proposalPayload?.body]) {
    if (!allInlineTokensValid(textField, triggerEvent, priorStepIds)) return false;
  }

  switch (step.actionType) {
    case 'kernel.flow.create_task':
      return nonEmptyStr(cfg.title);
    case 'projects.flow.create_task':
      return uuidOrCompatibleToken(cfg.projectId, triggerEvent, priorStepIds) && nonEmptyStr(cfg.title);
    case 'projects.flow.create_project_from_template': {
      const hasTemplateId = nonEmptyStr(cfg.templateId);
      const hasBuiltinKey = nonEmptyStr(cfg.builtinKey);
      if (hasTemplateId === hasBuiltinKey) return false;
      if (hasTemplateId) return uuidOrCompatibleToken(cfg.templateId, triggerEvent, priorStepIds);
      const trimmedBuiltinKey = typeof cfg.builtinKey === 'string' ? cfg.builtinKey.trim() : cfg.builtinKey;
      return zBuiltinProjectTemplateKey.safeParse(trimmedBuiltinKey).success;
    }
    case 'crm.flow.move_deal':
      return (
        uuidOrCompatibleToken(cfg.stageId, triggerEvent, priorStepIds) &&
        uuidOrCompatibleToken(cfg.dealId ?? '{{trigger.deal.id}}', triggerEvent, priorStepIds)
      );
    case 'kernel.flow.assign_conversation':
      return (
        uuidOrCompatibleToken(cfg.assigneeUserId, triggerEvent, priorStepIds) &&
        uuidOrCompatibleToken(cfg.conversationId ?? '{{trigger.conversation.id}}', triggerEvent, priorStepIds)
      );
    case 'kernel.flow.add_conversation_note':
      return (
        nonEmptyStr(cfg.body) &&
        uuidOrCompatibleToken(cfg.conversationId ?? '{{trigger.conversation.id}}', triggerEvent, priorStepIds)
      );
    case 'kernel.calendar.leave_block_add': {
      if (!nonEmptyStr(cfg.title)) return false;
      if (triggerEvent === undefined || triggerEvent === 'hr.leave.approved') return true;
      const hasExplicitUser = uuidOrCompatibleToken(cfg.userId ?? cfg.employeeUserId, triggerEvent, priorStepIds);
      const hasExplicitStart = validDateOrTimestamp(cfg.startsAt ?? cfg.startOn);
      const hasExplicitEnd = validDateOrTimestamp(cfg.endsAt ?? cfg.endOn ?? cfg.startOn);
      return hasExplicitUser && hasExplicitStart && hasExplicitEnd;
    }
    case 'messenger.message.system_post':
      return uuidOrCompatibleToken(cfg.channelId, triggerEvent, priorStepIds) && nonEmptyStr(cfg.body);
    case 'kernel.conversation.reply_approved': {
      const p = readProposalPayload(cfg);
      return uuidOrCompatibleToken(p.conversationId, triggerEvent, priorStepIds) && nonEmptyStr(p.body);
    }
    case 'crm.quote.send_approved': {
      const p = readProposalPayload(cfg);
      const rawQuoteId = p.quoteId ?? p.id;
      if (
        triggerEvent === 'crm.quote.accepted' &&
        typeof rawQuoteId === 'string' &&
        /^\{\{\s*trigger\.quote\.id\s*\}\}$/.test(rawQuoteId.trim())
      ) {
        return false;
      }
      return uuidOrCompatibleToken(rawQuoteId, triggerEvent, priorStepIds);
    }
    case 'crm.booking.zns_remind_approved': {
      const p = readProposalPayload(cfg);
      return uuidOrCompatibleToken(p.bookingId, triggerEvent, priorStepIds);
    }
    case 'crm.order.zns_notify_approved': {
      const p = readProposalPayload(cfg);
      return uuidOrCompatibleToken(p.orderId, triggerEvent, priorStepIds);
    }
    case 'email.campaign.schedule_approved': {
      const p = readProposalPayload(cfg);
      return uuidOnlyStr(p.campaignId ?? p.id);
    }
    case 'sign.envelope_draft.create_approved': {
      const p = readProposalPayload(cfg);
      if (!allInlineTokensValid(p.renewalBrief, triggerEvent, priorStepIds)) return false;
      const tplId = nonEmptyStr(p.templateId) ? p.templateId : null;
      const srcEnvId = nonEmptyStr(p.sourceEnvelopeId) ? p.sourceEnvelopeId : null;
      const srcFileId = nonEmptyStr(p.sourceFileId) ? p.sourceFileId : null;
      if (!tplId && !srcEnvId && !srcFileId) return false;
      if (tplId && !uuidOrCompatibleToken(tplId, triggerEvent, priorStepIds)) return false;
      if (srcEnvId && !uuidOrCompatibleToken(srcEnvId, triggerEvent, priorStepIds)) return false;
      if (srcFileId && !uuidOrCompatibleToken(srcFileId, triggerEvent, priorStepIds)) return false;
      if (nonEmptyStr(p.dealId) && !uuidOrCompatibleToken(p.dealId, triggerEvent, priorStepIds)) return false;
      return true;
    }
    default:
      return true;
  }
}

const TOP_LEVEL_ID_KEYS = [
  'projectId',
  'templateId',
  'builtinKey',
  'dealId',
  'stageId',
  'assigneeUserId',
  'conversationId',
  'channelId',
  'legalEntityId',
] as const;

const DROP_WHEN_BLANK_ID_KEYS = new Set<string>(['legalEntityId', 'conversationId', 'dealId']);

const PAYLOAD_ID_KEYS = [
  'conversationId',
  'quoteId',
  'id',
  'bookingId',
  'orderId',
  'campaignId',
  'draftId',
  'templateId',
  'sourceEnvelopeId',
  'sourceFileId',
  'dealId',
] as const;

export function normalizeStepsForSubmit(steps: readonly FlowStep[]): FlowStep[] {
  return steps.map((step) => {
    const cfg: Record<string, unknown> = { ...step.config };
    for (const key of TOP_LEVEL_ID_KEYS) {
      if (typeof cfg[key] === 'string') {
        const trimmed = (cfg[key] as string).trim();
        if (DROP_WHEN_BLANK_ID_KEYS.has(key) && trimmed.length === 0) {
          delete cfg[key];
        } else {
          cfg[key] = trimmed;
        }
      }
    }
    const meta = FLOW_ACTION_CATALOG[step.actionType];
    if (meta?.mode === 'proposal') {
      if (typeof cfg.title === 'string') {
        const trimmed = cfg.title.trim();
        if (trimmed.length > 0) cfg.title = trimmed;
        else delete cfg.title;
      }
      if (cfg.payload && typeof cfg.payload === 'object' && !Array.isArray(cfg.payload)) {
        const nextPayload: Record<string, unknown> = { ...(cfg.payload as Record<string, unknown>) };
        for (const key of PAYLOAD_ID_KEYS) {
          if (typeof nextPayload[key] === 'string') {
            const trimmed = (nextPayload[key] as string).trim();
            if (step.actionType === 'sign.envelope_draft.create_approved' && trimmed.length === 0) {
              delete nextPayload[key];
            } else {
              nextPayload[key] = trimmed;
            }
          }
        }
        cfg.payload = nextPayload;
      }
    }
    return { ...step, config: cfg };
  });
}

export interface FlowPickerOption {
  readonly id: string;
  readonly label: string;
}

export interface FlowPickerGroup {
  readonly options: readonly FlowPickerOption[];
  readonly loading: boolean;
  readonly moduleOff?: boolean | undefined;
  readonly hasError?: boolean | undefined;
  readonly truncated?: boolean | undefined;
}

export interface FlowBuilderPickerData {
  readonly channels: FlowPickerGroup;
  readonly projects: FlowPickerGroup;
  readonly stages: FlowPickerGroup;
  readonly members: FlowPickerGroup;
}

const EMPTY_PICKER_GROUP: FlowPickerGroup = { options: [], loading: false };
const EMPTY_PICKER_DATA: FlowBuilderPickerData = {
  channels: EMPTY_PICKER_GROUP,
  projects: EMPTY_PICKER_GROUP,
  stages: EMPTY_PICKER_GROUP,
  members: EMPTY_PICKER_GROUP,
};

const TRIGGER_TARGET_FIELDS: Readonly<
  Record<'project' | 'stage' | 'member', ReadonlyArray<{ field: string; labelKey: string }>>
> = {
  project: [
    { field: 'task.projectId', labelKey: 'taskProject' },
    { field: 'budget.projectId', labelKey: 'budgetProject' },
  ],
  stage: [{ field: 'deal.stageId', labelKey: 'dealStage' }],
  member: [
    { field: 'deal.ownerUserId', labelKey: 'dealOwner' },
    { field: 'booking.hostUserId', labelKey: 'bookingHost' },
    { field: 'leave.employeeUserId', labelKey: 'leaveEmployee' },
  ],
};

function getTriggerTargetOptions(
  triggerEvent: FlowTriggerEvent | undefined,
  kind: 'project' | 'stage' | 'member',
  t: ReturnType<typeof useTranslations<'aiFlowsPage'>>,
): FlowPickerOption[] {
  if (!triggerEvent) return [];
  const meta = FLOW_TRIGGER_CATALOG[triggerEvent];
  if (!meta) return [];
  const available = new Set(meta.fields.map((f) => f.key));
  const result: FlowPickerOption[] = [];
  for (const item of TRIGGER_TARGET_FIELDS[kind]) {
    if (!available.has(item.field)) continue;
    result.push({
      id: `{{trigger.${item.field}}}`,
      label: t(`builder.pickers.triggerTokens.${item.labelKey}` as never),
    });
  }
  return result;
}

export function FlowTargetPicker({
  ctrl,
  value,
  group,
  triggerOptions = [],
  placeholder,
  emptyLabel,
  moduleOffLabel,
  testId,
  onChange,
}: {
  ctrl: FieldControl;
  value: string;
  group: FlowPickerGroup;
  triggerOptions?: readonly FlowPickerOption[] | undefined;
  placeholder: string;
  emptyLabel: string;
  moduleOffLabel?: string | undefined;
  testId: string;
  onChange: (nextValue: string) => void;
}) {
  const t = useTranslations('aiFlowsPage');
  const trimmed = value.trim();
  const matched = trimmed
    ? [...triggerOptions, ...group.options].find((opt) => opt.id.toLowerCase() === trimmed.toLowerCase())
    : undefined;
  const selectValue = matched ? matched.id : trimmed;
  const hasCustomValue = trimmed.length > 0 && !matched;
  const hasAnyOptions = triggerOptions.length > 0 || group.options.length > 0;

  const blankLabel = group.loading
    ? t('builder.pickers.loading')
    : group.moduleOff && moduleOffLabel && triggerOptions.length === 0
      ? moduleOffLabel
      : group.hasError && triggerOptions.length === 0
        ? t('builder.pickers.loadFailed')
        : !hasAnyOptions
          ? emptyLabel
          : placeholder;

  return (
    <div>
      <NativeSelect
        {...ctrl}
        className="w-full"
        value={selectValue}
        data-testid={testId}
        onChange={(e) => onChange(e.target.value)}
      >
        <NativeSelectOption value="">{blankLabel}</NativeSelectOption>
        {hasCustomValue && (
          <NativeSelectOption value={trimmed}>
            {t('builder.pickers.customValue', { value: trimmed })}
          </NativeSelectOption>
        )}
        {triggerOptions.length > 0 ? (
          <>
            <NativeSelectOptGroup label={t('builder.pickers.fromTriggerGroup')}>
              {triggerOptions.map((opt) => (
                <NativeSelectOption key={opt.id} value={opt.id}>
                  {opt.label}
                </NativeSelectOption>
              ))}
            </NativeSelectOptGroup>
            {group.options.length > 0 && (
              <NativeSelectOptGroup label={t('builder.pickers.workspaceGroup')}>
                {group.options.map((opt) => (
                  <NativeSelectOption key={opt.id} value={opt.id}>
                    {opt.label}
                  </NativeSelectOption>
                ))}
              </NativeSelectOptGroup>
            )}
          </>
        ) : (
          group.options.map((opt) => (
            <NativeSelectOption key={opt.id} value={opt.id}>
              {opt.label}
            </NativeSelectOption>
          ))
        )}
      </NativeSelect>
      {group.truncated && (
        <p className="mt-1 text-xs text-muted-foreground" data-testid={`${testId}-truncated`}>
          {t('builder.pickers.truncatedNotice', { count: group.options.length })}
        </p>
      )}
    </div>
  );
}

export function StepConfigFields({
  step,
  index,
  triggerEvent,
  pickers = EMPTY_PICKER_DATA,
  onConfigChange,
}: {
  step: FlowStep;
  index: number;
  triggerEvent?: FlowTriggerEvent | undefined;
  pickers?: FlowBuilderPickerData | undefined;
  onConfigChange: (nextConfig: Record<string, unknown>) => void;
}) {
  const t = useTranslations('aiFlowsPage');
  const readStr = (key: string): string => (typeof step.config[key] === 'string' ? (step.config[key] as string) : '');
  const setStr = (key: string, value: string) => onConfigChange({ ...step.config, [key]: value });

  switch (step.actionType) {
    case 'kernel.flow.create_task':
      return (
        <div className="grid gap-3 sm:grid-cols-2">
          <Field id={`step-${index}-title`} label={t('builder.fields.taskTitle')}>
            {(ctrl) => (
              <Input
                {...ctrl}
                value={readStr('title')}
                placeholder={t('builder.fields.taskTitlePlaceholder')}
                onChange={(e) => setStr('title', e.target.value)}
              />
            )}
          </Field>
          <Field id={`step-${index}-desc`} label={t('builder.fields.description')}>
            {(ctrl) => (
              <Input
                {...ctrl}
                value={readStr('description')}
                placeholder={t('builder.fields.descriptionPlaceholder')}
                onChange={(e) => setStr('description', e.target.value)}
              />
            )}
          </Field>
        </div>
      );

    case 'projects.flow.create_task':
      return (
        <div className="grid gap-3 sm:grid-cols-2">
          <Field id={`step-${index}-projectId`} label={t('builder.fields.projectId')}>
            {(ctrl) => (
              <FlowTargetPicker
                ctrl={ctrl}
                value={readStr('projectId')}
                group={pickers.projects}
                triggerOptions={getTriggerTargetOptions(triggerEvent, 'project', t)}
                placeholder={t('builder.pickers.selectProject')}
                emptyLabel={t('builder.pickers.noProjects')}
                moduleOffLabel={t('builder.pickers.projectsOff')}
                testId={`step-${index}-project-picker`}
                onChange={(nextValue) => setStr('projectId', nextValue)}
              />
            )}
          </Field>
          <Field id={`step-${index}-title`} label={t('builder.fields.taskTitle')}>
            {(ctrl) => (
              <Input
                {...ctrl}
                value={readStr('title')}
                placeholder={t('builder.fields.taskTitlePlaceholder')}
                onChange={(e) => setStr('title', e.target.value)}
              />
            )}
          </Field>
        </div>
      );

    case 'projects.flow.create_project_from_template': {
      const currentBuiltinKey = readStr('builtinKey').trim();
      const isValidBuiltinKey = zBuiltinProjectTemplateKey.safeParse(currentBuiltinKey).success;
      return (
        <div className="grid gap-3 sm:grid-cols-2">
          <Field id={`step-${index}-builtinKey`} label={t('builder.fields.templateKey')}>
            {(ctrl) => (
              <NativeSelect
                {...ctrl}
                className="w-full"
                value={isValidBuiltinKey ? currentBuiltinKey : ''}
                onChange={(e) => {
                  const next: Record<string, unknown> = { ...step.config, builtinKey: e.target.value };
                  delete next.templateId;
                  onConfigChange(next);
                }}
              >
                {!isValidBuiltinKey && (
                  <NativeSelectOption value="">{t('builder.fields.selectTemplate')}</NativeSelectOption>
                )}
                {BUILTIN_PROJECT_TEMPLATE_KEYS.map((key) => (
                  <NativeSelectOption key={key} value={key}>
                    {t(`builder.fields.builtinTemplates.${key.replaceAll('-', '_')}` as never)}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            )}
          </Field>
          <Field id={`step-${index}-name`} label={t('builder.fields.projectName')}>
            {(ctrl) => (
              <Input
                {...ctrl}
                value={readStr('name')}
                placeholder={t('builder.fields.projectNamePlaceholder')}
                onChange={(e) => setStr('name', e.target.value)}
              />
            )}
          </Field>
        </div>
      );
    }

    case 'messenger.message.system_post':
      return (
        <div className="space-y-3">
          <Field id={`step-${index}-channelId`} label={t('builder.fields.channelId')}>
            {(ctrl) => (
              <FlowTargetPicker
                ctrl={ctrl}
                value={readStr('channelId')}
                group={pickers.channels}
                placeholder={t('builder.pickers.selectChannel')}
                emptyLabel={t('builder.pickers.noChannels')}
                moduleOffLabel={t('builder.pickers.messengerOff')}
                testId={`step-${index}-channel-picker`}
                onChange={(nextValue) => setStr('channelId', nextValue)}
              />
            )}
          </Field>
          <Field id={`step-${index}-body`} label={t('builder.fields.messageBody')}>
            {(ctrl) => (
              <Textarea
                {...ctrl}
                rows={2}
                value={readStr('body')}
                placeholder={t('builder.fields.messageBodyPlaceholder')}
                onChange={(e) => setStr('body', e.target.value)}
              />
            )}
          </Field>
        </div>
      );

    case 'kernel.flow.add_conversation_note':
      return (
        <div className="space-y-3">
          <Field id={`step-${index}-convId`} label={t('builder.fields.conversationId')}>
            {(ctrl) => (
              <Input
                {...ctrl}
                value={readStr('conversationId')}
                placeholder="{{trigger.conversation.id}}"
                onChange={(e) => setStr('conversationId', e.target.value)}
              />
            )}
          </Field>
          <Field id={`step-${index}-body`} label={t('builder.fields.messageBody')}>
            {(ctrl) => (
              <Textarea
                {...ctrl}
                rows={2}
                value={readStr('body')}
                placeholder={t('builder.fields.messageBodyPlaceholder')}
                onChange={(e) => setStr('body', e.target.value)}
              />
            )}
          </Field>
        </div>
      );

    case 'kernel.conversation.reply_approved': {
      const payload = readProposalPayload(step.config);
      const convId = typeof payload.conversationId === 'string' ? payload.conversationId : '';
      const body = typeof payload.body === 'string' ? payload.body : '';
      return (
        <div className="space-y-3">
          <Field id={`step-${index}-proposalTitle`} label={t('builder.fields.proposalTitle')}>
            {(ctrl) => (
              <Input
                {...ctrl}
                value={readStr('title')}
                placeholder={t('builder.fields.proposalTitlePlaceholder')}
                onChange={(e) => onConfigChange(buildProposalConfig(step.config, {}, e.target.value))}
              />
            )}
          </Field>
          <Field id={`step-${index}-convId`} label={t('builder.fields.conversationId')}>
            {(ctrl) => (
              <Input
                {...ctrl}
                value={convId}
                placeholder="{{trigger.conversation.id}}"
                onChange={(e) =>
                  onConfigChange(buildProposalConfig(step.config, { conversationId: e.target.value }))
                }
              />
            )}
          </Field>
          <Field id={`step-${index}-body`} label={t('builder.fields.messageBody')}>
            {(ctrl) => (
              <Textarea
                {...ctrl}
                rows={2}
                value={body}
                placeholder={t('builder.fields.messageBodyPlaceholder')}
                onChange={(e) =>
                  onConfigChange(buildProposalConfig(step.config, { body: e.target.value }))
                }
              />
            )}
          </Field>
        </div>
      );
    }

    case 'crm.quote.send_approved': {
      const payload = readProposalPayload(step.config);
      const quoteId = typeof payload.quoteId === 'string' ? payload.quoteId : '';
      const via = payload.via === 'email' ? 'email' : 'link';
      return (
        <div className="space-y-3">
          <Field id={`step-${index}-proposalTitle`} label={t('builder.fields.proposalTitle')}>
            {(ctrl) => (
              <Input
                {...ctrl}
                value={readStr('title')}
                placeholder={t('builder.fields.proposalTitlePlaceholder')}
                onChange={(e) => onConfigChange(buildProposalConfig(step.config, {}, e.target.value))}
              />
            )}
          </Field>
          <div className="grid gap-3 sm:grid-cols-2">
            <Field id={`step-${index}-quoteId`} label={t('builder.fields.quoteId')}>
              {(ctrl) => (
                <Input
                  {...ctrl}
                  value={quoteId}
                  placeholder="{{trigger.quote.id}}"
                  onChange={(e) =>
                    onConfigChange(buildProposalConfig(step.config, { quoteId: e.target.value }))
                  }
                />
              )}
            </Field>
            <Field id={`step-${index}-via`} label={t('builder.fields.quoteVia')}>
              {(ctrl) => (
                <NativeSelect
                  {...ctrl}
                  className="w-full"
                  value={via}
                  onChange={(e) =>
                    onConfigChange(buildProposalConfig(step.config, { via: e.target.value }))
                  }
                >
                  <NativeSelectOption value="link">{t('builder.fields.quoteViaLink')}</NativeSelectOption>
                  <NativeSelectOption value="email">{t('builder.fields.quoteViaEmail')}</NativeSelectOption>
                </NativeSelect>
              )}
            </Field>
          </div>
        </div>
      );
    }

    case 'crm.booking.zns_remind_approved': {
      const payload = readProposalPayload(step.config);
      const bookingId = typeof payload.bookingId === 'string' ? payload.bookingId : '';
      return (
        <div className="grid gap-3 sm:grid-cols-2">
          <Field id={`step-${index}-bookingId`} label={t('builder.fields.bookingId')}>
            {(ctrl) => (
              <Input
                {...ctrl}
                value={bookingId}
                placeholder="{{trigger.booking.id}}"
                onChange={(e) =>
                  onConfigChange(buildProposalConfig(step.config, { bookingId: e.target.value }))
                }
              />
            )}
          </Field>
          <Field id={`step-${index}-proposalTitle`} label={t('builder.fields.proposalTitle')}>
            {(ctrl) => (
              <Input
                {...ctrl}
                value={readStr('title')}
                placeholder={t('builder.fields.proposalTitlePlaceholder')}
                onChange={(e) => onConfigChange(buildProposalConfig(step.config, {}, e.target.value))}
              />
            )}
          </Field>
        </div>
      );
    }

    case 'crm.order.zns_notify_approved': {
      const payload = readProposalPayload(step.config);
      const orderId = typeof payload.orderId === 'string' ? payload.orderId : '';
      const noticeType =
        payload.noticeType === 'order_shipped' || payload.noticeType === 'order_delivered'
          ? payload.noticeType
          : 'order_confirmed';
      return (
        <div className="space-y-3">
          <Field id={`step-${index}-proposalTitle`} label={t('builder.fields.proposalTitle')}>
            {(ctrl) => (
              <Input
                {...ctrl}
                value={readStr('title')}
                placeholder={t('builder.fields.proposalTitlePlaceholder')}
                onChange={(e) => onConfigChange(buildProposalConfig(step.config, {}, e.target.value))}
              />
            )}
          </Field>
          <div className="grid gap-3 sm:grid-cols-2">
            <Field id={`step-${index}-orderId`} label={t('builder.fields.orderId')}>
              {(ctrl) => (
                <Input
                  {...ctrl}
                  value={orderId}
                  placeholder="{{trigger.salesOrder.id}}"
                  onChange={(e) =>
                    onConfigChange(buildProposalConfig(step.config, { orderId: e.target.value }))
                  }
                />
              )}
            </Field>
            <Field id={`step-${index}-noticeType`} label={t('builder.fields.orderNoticeType')}>
              {(ctrl) => (
                <NativeSelect
                  {...ctrl}
                  className="w-full"
                  value={noticeType}
                  onChange={(e) =>
                    onConfigChange(buildProposalConfig(step.config, { noticeType: e.target.value }))
                  }
                >
                  <NativeSelectOption value="order_confirmed">
                    {t('builder.fields.orderNoticeConfirmed')}
                  </NativeSelectOption>
                  <NativeSelectOption value="order_shipped">
                    {t('builder.fields.orderNoticeShipped')}
                  </NativeSelectOption>
                  <NativeSelectOption value="order_delivered">
                    {t('builder.fields.orderNoticeDelivered')}
                  </NativeSelectOption>
                </NativeSelect>
              )}
            </Field>
          </div>
        </div>
      );
    }

    case 'email.campaign.schedule_approved': {
      const payload = readProposalPayload(step.config);
      const campaignId =
        typeof payload.campaignId === 'string'
          ? payload.campaignId
          : typeof payload.id === 'string'
            ? payload.id
            : '';
      return (
        <div className="grid gap-3 sm:grid-cols-2">
          <Field id={`step-${index}-campaignId`} label={t('builder.fields.campaignId')}>
            {(ctrl) => (
              <Input
                {...ctrl}
                value={campaignId}
                placeholder={t('builder.fields.uuidPlaceholder')}
                onChange={(e) =>
                  onConfigChange(buildProposalConfig(step.config, { campaignId: e.target.value, id: undefined }))
                }
              />
            )}
          </Field>
          <Field id={`step-${index}-proposalTitle`} label={t('builder.fields.proposalTitle')}>
            {(ctrl) => (
              <Input
                {...ctrl}
                value={readStr('title')}
                placeholder={t('builder.fields.proposalTitlePlaceholder')}
                onChange={(e) => onConfigChange(buildProposalConfig(step.config, {}, e.target.value))}
              />
            )}
          </Field>
        </div>
      );
    }

    case 'sign.envelope_draft.create_approved': {
      const payload = readProposalPayload(step.config);
      const templateId = typeof payload.templateId === 'string' ? payload.templateId : '';
      const sourceEnvelopeId = typeof payload.sourceEnvelopeId === 'string' ? payload.sourceEnvelopeId : '';
      const dealId = typeof payload.dealId === 'string' ? payload.dealId : '';
      const renewalBrief = typeof payload.renewalBrief === 'string' ? payload.renewalBrief : '';
      const updateSignPayload = (patch: Record<string, unknown>, nextTitle?: string) => {
        const cleaned: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(patch)) {
          cleaned[k] = typeof v === 'string' && v.trim().length === 0 ? undefined : v;
        }
        onConfigChange(buildProposalConfig(step.config, cleaned, nextTitle));
      };
      return (
        <div className="space-y-3">
          <div className="grid gap-3 sm:grid-cols-2">
            <Field id={`step-${index}-signTemplateId`} label={t('builder.fields.signTemplateId')}>
              {(ctrl) => (
                <Input
                  {...ctrl}
                  className="min-h-11"
                  value={templateId}
                  placeholder={t('builder.fields.uuidPlaceholder')}
                  onChange={(e) => updateSignPayload({ templateId: e.target.value })}
                />
              )}
            </Field>
            <Field id={`step-${index}-signSourceEnvelopeId`} label={t('builder.fields.signSourceEnvelopeId')}>
              {(ctrl) => (
                <Input
                  {...ctrl}
                  className="min-h-11"
                  value={sourceEnvelopeId}
                  placeholder="{{trigger.envelope.id}}"
                  onChange={(e) => updateSignPayload({ sourceEnvelopeId: e.target.value })}
                />
              )}
            </Field>
          </div>
          <div className="grid gap-3 sm:grid-cols-2">
            <Field id={`step-${index}-signDealId`} label={t('builder.fields.signDealId')}>
              {(ctrl) => (
                <Input
                  {...ctrl}
                  className="min-h-11"
                  value={dealId}
                  placeholder="{{trigger.deal.id}}"
                  onChange={(e) => updateSignPayload({ dealId: e.target.value })}
                />
              )}
            </Field>
            <Field id={`step-${index}-proposalTitle`} label={t('builder.fields.proposalTitle')}>
              {(ctrl) => (
                <Input
                  {...ctrl}
                  className="min-h-11"
                  value={readStr('title')}
                  placeholder={t('builder.fields.signDraftTitlePlaceholder')}
                  onChange={(e) => updateSignPayload({}, e.target.value)}
                />
              )}
            </Field>
          </div>
          <Field id={`step-${index}-signRenewalBrief`} label={t('builder.fields.signRenewalBrief')}>
            {(ctrl) => (
              <Input
                {...ctrl}
                className="min-h-11"
                value={renewalBrief}
                placeholder={t('builder.fields.signRenewalBriefPlaceholder')}
                onChange={(e) => updateSignPayload({ renewalBrief: e.target.value })}
              />
            )}
          </Field>
          <p className="rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
            {t('builder.fields.signDraftOnlyHint')}
          </p>
        </div>
      );
    }

    case 'kernel.calendar.leave_block_add':
      return (
        <Field id={`step-${index}-title`} label={t('builder.fields.calendarTitle')}>
          {(ctrl) => (
            <Input
              {...ctrl}
              value={readStr('title')}
              placeholder={t('builder.fields.calendarTitlePlaceholder')}
              onChange={(e) => setStr('title', e.target.value)}
            />
          )}
        </Field>
      );

    case 'crm.flow.move_deal':
      return (
        <div className="grid gap-3 sm:grid-cols-2">
          <Field id={`step-${index}-dealId`} label={t('builder.fields.dealId')}>
            {(ctrl) => (
              <Input
                {...ctrl}
                value={readStr('dealId')}
                placeholder="{{trigger.deal.id}}"
                onChange={(e) => setStr('dealId', e.target.value)}
              />
            )}
          </Field>
          <Field id={`step-${index}-stageId`} label={t('builder.fields.stageId')}>
            {(ctrl) => (
              <FlowTargetPicker
                ctrl={ctrl}
                value={readStr('stageId')}
                group={pickers.stages}
                triggerOptions={getTriggerTargetOptions(triggerEvent, 'stage', t)}
                placeholder={t('builder.pickers.selectStage')}
                emptyLabel={t('builder.pickers.noStages')}
                moduleOffLabel={t('builder.pickers.crmOff')}
                testId={`step-${index}-stage-picker`}
                onChange={(nextValue) => setStr('stageId', nextValue)}
              />
            )}
          </Field>
        </div>
      );

    case 'kernel.flow.assign_conversation':
      return (
        <div className="grid gap-3 sm:grid-cols-2">
          <Field id={`step-${index}-convId`} label={t('builder.fields.conversationId')}>
            {(ctrl) => (
              <Input
                {...ctrl}
                value={readStr('conversationId')}
                placeholder="{{trigger.conversation.id}}"
                onChange={(e) => setStr('conversationId', e.target.value)}
              />
            )}
          </Field>
          <Field id={`step-${index}-assigneeUserId`} label={t('builder.fields.assigneeUserId')}>
            {(ctrl) => (
              <FlowTargetPicker
                ctrl={ctrl}
                value={readStr('assigneeUserId')}
                group={pickers.members}
                triggerOptions={getTriggerTargetOptions(triggerEvent, 'member', t)}
                placeholder={t('builder.pickers.selectMember')}
                emptyLabel={t('builder.pickers.noMembers')}
                testId={`step-${index}-member-picker`}
                onChange={(nextValue) => setStr('assigneeUserId', nextValue)}
              />
            )}
          </Field>
        </div>
      );

    case 'kernel.notification.dispatch':
      return (
        <p className="text-xs text-muted-foreground">{t('builder.fields.notificationHint')}</p>
      );

    case 'ai.classify':
    case 'ai.extract':
    case 'ai.summarize':
    case 'ai.draft':
      return (
        <p className="text-xs text-muted-foreground">{t('builder.fields.aiStepHint')}</p>
      );

    default:
      return (
        <Field id={`step-${index}-proposalTitle`} label={t('builder.fields.proposalTitle')}>
          {(ctrl) => (
            <Input
              {...ctrl}
              value={readStr('title')}
              placeholder={t('builder.fields.proposalTitlePlaceholder')}
              onChange={(e) => onConfigChange(buildProposalConfig(step.config, {}, e.target.value))}
            />
          )}
        </Field>
      );
  }
}

export function FlowBuilderSheet({
  open,
  initial,
  entities,
  saving,
  saveError,
  onOpenChange,
  onSaveCreate,
  onSaveUpdate,
}: {
  open: boolean;
  initial: BuilderInitialState;
  entities: ReadonlyArray<{ id: string; name: string }>;
  saving: boolean;
  saveError: unknown;
  onOpenChange: (open: boolean) => void;
  onSaveCreate: (input: FlowCreateInput) => void;
  onSaveUpdate: (input: FlowUpdateInput) => void;
}) {
  const t = useTranslations('aiFlowsPage');
  const common = useTranslations('common');
  useModulesVersion();
  const activeModules = installedModules();
  const activeModuleSet = useMemo(() => new Set(activeModules), [activeModules]);

  const [name, setName] = useState(initial.name);
  const [description, setDescription] = useState(initial.description);
  const [triggerType, setTriggerType] = useState<FlowTriggerType>(initial.triggerType);
  const [triggerEvent, setTriggerEvent] = useState<FlowTriggerEvent>(initial.triggerEvent);
  const [triggerConfig, setTriggerConfig] = useState<Record<string, unknown>>(() => ({
    ...initial.triggerConfig,
  }));
  const [combinator, setCombinator] = useState<'and' | 'or'>(initial.conditions.combinator);
  const [conditionDrafts, setConditionDrafts] = useState<ConditionDraft[]>(() =>
    toConditionDrafts(initial.conditions.rules),
  );
  const [nestedGroups, setNestedGroups] = useState<readonly NestedConditionGroup[]>(
    () => initial.conditions.nestedGroups,
  );
  const [steps, setSteps] = useState<FlowStep[]>(initial.steps);
  const [legalEntityId, setLegalEntityId] = useState<string>(initial.legalEntityId ?? '');
  const [validationError, setValidationError] = useState<string | null>(null);

  const [dryRunLoading, setDryRunLoading] = useState(false);
  const [dryRunError, setDryRunError] = useState<unknown>(null);
  const [dryRunResult, setDryRunResult] = useState<FlowDryRunResult | null>(null);
  const dryRunSeqRef = useRef(0);
  const lastSyncedThresholdRef = useRef<number | null>(null);

  function getInitialSyncedThreshold(ev: FlowTriggerEvent, cfg: Readonly<Record<string, unknown>>): number | null {
    const linked = (FLOW_SCHEDULE_TRIGGER_EVENTS as readonly string[]).includes(ev)
      ? LINKED_THRESHOLD_CONDITION[ev as FlowScheduleTriggerEvent]
      : undefined;
    if (!linked) return null;
    const raw = cfg[linked.configKey];
    return typeof raw === 'number' && Number.isInteger(raw) ? raw : linked.defaultValue;
  }

  const messengerOn = activeModuleSet.has('messenger');
  const projectsOn = activeModuleSet.has('projects');
  const crmOn = activeModuleSet.has('crm');

  const hasChannelStep = steps.some((s) => s.actionType === 'messenger.message.system_post');
  const hasProjectStep = steps.some((s) => s.actionType === 'projects.flow.create_task');
  const hasStageStep = steps.some((s) => s.actionType === 'crm.flow.move_deal');
  const hasMemberStep = steps.some((s) => s.actionType === 'kernel.flow.assign_conversation');

  const publicChannelsQuery = useQuery({
    ...orpc.messenger.channelList.queryOptions({ input: { kind: 'public', limit: 100 } }),
    enabled: open && messengerOn && hasChannelStep,
  });
  const privateChannelsQuery = useQuery({
    ...orpc.messenger.channelList.queryOptions({ input: { kind: 'private', limit: 100 } }),
    enabled: open && messengerOn && hasChannelStep,
  });
  const projectsQuery = useQuery({
    ...orpc.projects.list.queryOptions({ input: { status: ['active', 'on_hold'], limit: 200 } }),
    enabled: open && projectsOn && hasProjectStep,
  });
  const pipelinesQuery = useQuery({
    ...orpc.crm.pipeline.list.queryOptions({ input: {} }),
    enabled: open && crmOn && hasStageStep,
  });
  const stagesQuery = useQuery({
    ...orpc.crm.pipeline.stages.queryOptions({ input: {} }),
    enabled: open && crmOn && hasStageStep,
  });
  const orgQuery = useQuery({
    ...orpc.org.get.queryOptions(),
    enabled: open && hasMemberStep,
  });

  const pickerData: FlowBuilderPickerData = useMemo(() => {
    const channelMap = new Map<string, FlowPickerOption>();
    for (const c of [...(publicChannelsQuery.data ?? []), ...(privateChannelsQuery.data ?? [])]) {
      if (c.archivedAt !== null || c.kind === 'dm' || !c.isMember || channelMap.has(c.id)) continue;
      channelMap.set(c.id, {
        id: c.id,
        label:
          c.kind === 'private'
            ? `#${c.name} (${t('builder.pickers.privateChannel')})`
            : `#${c.name}`,
      });
    }
    const channelOptions = [...channelMap.values()];

    const activePipelines = pipelinesQuery.data ?? [];
    const activePipelineById = new Map(activePipelines.map((p) => [p.id, p.name]));
    const multiPipeline = activePipelineById.size > 1;
    const stageOptions: FlowPickerOption[] = pipelinesQuery.data
      ? (stagesQuery.data ?? [])
          .filter((s) => !s.pipelineId || activePipelineById.has(s.pipelineId))
          .map((s) => {
            const pipelineName = s.pipelineId ? activePipelineById.get(s.pipelineId) : undefined;
            return {
              id: s.id,
              label: multiPipeline && pipelineName ? `${pipelineName} / ${s.name}` : s.name,
            };
          })
      : [];

    return {
      channels: {
        options: channelOptions,
        loading: publicChannelsQuery.isLoading || privateChannelsQuery.isLoading,
        moduleOff: !messengerOn,
        hasError: (publicChannelsQuery.isError || privateChannelsQuery.isError) && channelOptions.length === 0,
      },
      projects: {
        options: (projectsQuery.data?.projects ?? []).map((p) => ({
          id: p.id,
          label: p.name,
        })),
        loading: projectsQuery.isLoading,
        moduleOff: !projectsOn,
        hasError: projectsQuery.isError,
        truncated: projectsQuery.data?.truncated === true,
      },
      stages: {
        options: stageOptions,
        loading: stagesQuery.isLoading || pipelinesQuery.isLoading,
        moduleOff: !crmOn,
        hasError: stagesQuery.isError || pipelinesQuery.isError,
      },
      members: {
        options: (orgQuery.data?.members ?? [])
          .filter((m) => m.role !== 'viewer')
          .map((m) => ({
            id: m.userId,
            label: m.displayName ? `${m.displayName} (${m.email})` : m.email,
          })),
        loading: orgQuery.isLoading,
        hasError: orgQuery.isError,
      },
    };
  }, [
    publicChannelsQuery.data,
    publicChannelsQuery.isLoading,
    publicChannelsQuery.isError,
    privateChannelsQuery.data,
    privateChannelsQuery.isLoading,
    privateChannelsQuery.isError,
    messengerOn,
    projectsQuery.data,
    projectsQuery.isLoading,
    projectsQuery.isError,
    projectsOn,
    pipelinesQuery.data,
    pipelinesQuery.isLoading,
    pipelinesQuery.isError,
    stagesQuery.data,
    stagesQuery.isLoading,
    stagesQuery.isError,
    crmOn,
    orgQuery.data,
    orgQuery.isLoading,
    orgQuery.isError,
    t,
  ]);

  function invalidateDryRun() {
    dryRunSeqRef.current += 1;
    setDryRunLoading(false);
    setDryRunError(null);
    setDryRunResult(null);
  }

  useEffect(() => {
    if (!open) return;
    dryRunSeqRef.current += 1;
    setName(initial.name);
    setDescription(initial.description);
    setTriggerType(initial.triggerType);
    setTriggerEvent(initial.triggerEvent);
    setTriggerConfig({ ...initial.triggerConfig });
    lastSyncedThresholdRef.current = getInitialSyncedThreshold(initial.triggerEvent, initial.triggerConfig);
    setCombinator(initial.conditions.combinator);
    setConditionDrafts(toConditionDrafts(initial.conditions.rules));
    setNestedGroups(initial.conditions.nestedGroups);
    setSteps(initial.steps);
    setLegalEntityId(initial.legalEntityId ?? '');
    setValidationError(null);
    setDryRunLoading(false);
    setDryRunError(null);
    setDryRunResult(null);
  }, [open, initial]);

  const triggerMeta = FLOW_TRIGGER_CATALOG[triggerEvent];
  const triggerOptions: readonly FlowTriggerEvent[] =
    triggerType === 'schedule' ? FLOW_SCHEDULE_TRIGGER_EVENTS : FLOW_EVENT_TRIGGER_EVENTS;

  function handleTriggerTypeChange(nextType: FlowTriggerType) {
    setTriggerType(nextType);
    const nextEvent: FlowTriggerEvent =
      nextType === 'schedule' ? FLOW_SCHEDULE_TRIGGER_EVENTS[0] : FLOW_EVENT_TRIGGER_EVENTS[0];
    const nextCfg = getDefaultFlowTriggerConfig(nextEvent);
    setTriggerEvent(nextEvent);
    setTriggerConfig(nextCfg);
    lastSyncedThresholdRef.current = getInitialSyncedThreshold(nextEvent, nextCfg);
    setConditionDrafts([]);
    setNestedGroups([]);
    invalidateDryRun();
  }

  function handleTriggerEventChange(nextEvent: FlowTriggerEvent) {
    const nextCfg = getDefaultFlowTriggerConfig(nextEvent);
    setTriggerEvent(nextEvent);
    setTriggerConfig(nextCfg);
    lastSyncedThresholdRef.current = getInitialSyncedThreshold(nextEvent, nextCfg);
    setConditionDrafts([]);
    setNestedGroups([]);
    invalidateDryRun();
  }

  function handleTriggerConfigChange(
    nextConfig: Record<string, unknown>,
    changedField?: { key: string; prev: unknown; next: unknown },
  ) {
    setTriggerConfig(nextConfig);
    setValidationError(null);
    const linked = (FLOW_SCHEDULE_TRIGGER_EVENTS as readonly string[]).includes(triggerEvent)
      ? LINKED_THRESHOLD_CONDITION[triggerEvent as FlowScheduleTriggerEvent]
      : undefined;
    if (
      linked &&
      changedField &&
      changedField.key === linked.configKey &&
      typeof changedField.next === 'number' &&
      Number.isInteger(changedField.next) &&
      validateFlowTriggerConfig(triggerEvent, nextConfig) === null
    ) {
      const prevThreshold =
        lastSyncedThresholdRef.current ??
        (typeof changedField.prev === 'number' ? changedField.prev : linked.defaultValue);
      const prevStr = String(prevThreshold);
      const nextStr = String(changedField.next);
      lastSyncedThresholdRef.current = changedField.next;
      setConditionDrafts((prevRows) =>
        prevRows.map((row) =>
          row.field === linked.field && row.op === linked.op && row.valueText.trim() === prevStr
            ? { ...row, valueText: nextStr }
            : row,
        ),
      );
    }
    invalidateDryRun();
  }

  const nestedLeafCount = nestedGroups.reduce((sum, g) => sum + g.rules.length, 0);

  function addConditionRow() {
    if (conditionDrafts.length + nestedLeafCount >= FLOW_LIMITS.MAX_CONDITION_LEAVES) return;
    const firstField = triggerMeta.fields[0];
    if (!firstField) return;
    const defaultOp = getAllowedOpsForFieldKind(firstField.kind)[0] ?? 'eq';
    setConditionDrafts((prev) => [
      ...prev,
      {
        field: firstField.key,
        op: defaultOp,
        valueText: firstField.kind === 'boolean' ? 'true' : '',
      },
    ]);
    invalidateDryRun();
  }

  function updateConditionRow(index: number, patch: Partial<ConditionDraft>) {
    setConditionDrafts((prev) =>
      prev.map((row, idx) => {
        if (idx !== index) return row;
        const next = { ...row, ...patch };
        const fieldSpec = triggerMeta.fields.find((f) => f.key === next.field);
        if (patch.field && patch.field !== row.field && fieldSpec) {
          const ops = getAllowedOpsForFieldKind(fieldSpec.kind);
          if (!ops.includes(next.op)) next.op = ops[0] ?? 'eq';
          next.valueText = fieldSpec.kind === 'boolean' ? 'true' : '';
        } else if (
          fieldSpec?.kind === 'boolean' &&
          next.op !== 'is_set' &&
          next.op !== 'is_empty' &&
          next.valueText !== 'true' &&
          next.valueText !== 'false'
        ) {
          next.valueText = 'true';
        }
        return next;
      }),
    );
    invalidateDryRun();
  }

  function removeConditionRow(index: number) {
    setConditionDrafts((prev) => prev.filter((_, idx) => idx !== index));
    invalidateDryRun();
  }

  function addStep() {
    if (steps.length >= FLOW_LIMITS.MAX_STEPS_PER_FLOW) return;
    const usedIds = new Set(steps.map((s) => s.id));
    let n = steps.length + 1;
    while (usedIds.has(`step_${n}`)) n += 1;
    setSteps((prev) => [
      ...prev,
      {
        id: `step_${n}`,
        kind: 'action',
        actionType: 'kernel.notification.dispatch',
        config: { ...FLOW_ACTION_CATALOG['kernel.notification.dispatch'].defaultConfig },
      },
    ]);
  }

  function changeStepAction(index: number, actionType: FlowAllowedAction) {
    const meta = FLOW_ACTION_CATALOG[actionType];
    setSteps((prev) =>
      prev.map((step, idx) => {
        if (idx !== index) return step;
        return {
          id: step.id,
          kind: meta.kind,
          actionType,
          config: { ...meta.defaultConfig },
          ...(meta.kind === 'ai' ? { onAiUnavailable: step.onAiUnavailable ?? 'use_deterministic_fallback' } : {}),
        };
      }),
    );
  }

  function moveStep(index: number, dir: -1 | 1) {
    const nextIdx = index + dir;
    if (nextIdx < 0 || nextIdx >= steps.length) return;
    setSteps((prev) => {
      const copy = [...prev];
      const item = copy[index];
      const other = copy[nextIdx];
      if (!item || !other) return prev;
      copy[index] = other;
      copy[nextIdx] = item;
      return copy;
    });
  }

  function removeStep(index: number) {
    if (steps.length <= 1) return;
    setSteps((prev) => prev.filter((_, idx) => idx !== index));
  }

  async function runPreview() {
    setValidationError(null);
    const parsedConds = parseConditionDrafts(triggerEvent, combinator, conditionDrafts, nestedGroups);
    if (!parsedConds.ok) {
      setValidationError(t(`builder.errors.${parsedConds.errorKey}` as never));
      return;
    }
    const nextTriggerConfig = canonicalizeTriggerConfig(triggerConfig);
    if (triggerType === 'schedule') {
      const triggerConfigIssue = validateFlowTriggerConfigIssue(triggerEvent, nextTriggerConfig);
      if (triggerConfigIssue) {
        setValidationError(formatTriggerConfigError(triggerConfigIssue));
        return;
      }
    }
    const seq = ++dryRunSeqRef.current;
    setDryRunLoading(true);
    setDryRunError(null);
    try {
      const res = await client.flows.dryRun({
        triggerType,
        triggerEvent,
        ...(triggerType === 'schedule' ? { triggerConfig: nextTriggerConfig } : {}),
        conditions: parsedConds.conditions,
        ...(legalEntityId ? { legalEntityId } : {}),
        limit: 10,
      });
      if (dryRunSeqRef.current !== seq) return;
      setDryRunResult(res);
    } catch (err) {
      if (dryRunSeqRef.current !== seq) return;
      setDryRunError(err);
    } finally {
      if (dryRunSeqRef.current === seq) setDryRunLoading(false);
    }
  }

  function formatTriggerConfigError(issue: FlowTriggerConfigError): string {
    const fieldLabel = issue.key
      ? t(`builder.scheduleConfig.fields.${issue.key}` as never)
      : '';
    switch (issue.code) {
      case 'cron_unknown_key':
        return t('builder.errors.triggerConfig.cron_unknown_key', {
          key: issue.key ?? '',
        });
      case 'schedule_unknown_key':
        return t('builder.errors.triggerConfig.schedule_unknown_key', {
          key: issue.key ?? '',
        });
      case 'schedule_integer_range':
        return t('builder.errors.triggerConfig.schedule_integer_range', {
          field: fieldLabel,
          min: issue.min ?? 0,
          max: issue.max ?? 0,
        });
      case 'schedule_enum_invalid':
        return t('builder.errors.triggerConfig.schedule_enum_invalid', {
          field: fieldLabel,
          values: issue.values ?? '',
        });
      case 'cron_hour_required':
        return t('builder.errors.triggerConfig.cron_hour_required');
      case 'cron_mutually_exclusive':
        return t('builder.errors.triggerConfig.cron_mutually_exclusive');
      case 'cron_weekday_range':
        return t('builder.errors.triggerConfig.cron_weekday_range');
      case 'cron_day_of_month_range':
        return t('builder.errors.triggerConfig.cron_day_of_month_range');
    }
  }

  function handleSubmit() {
    setValidationError(null);
    const trimmedName = name.trim();
    if (trimmedName.length === 0) {
      setValidationError(t('builder.errors.nameRequired'));
      return;
    }
    if (steps.length === 0) {
      setValidationError(t('builder.errors.stepsRequired'));
      return;
    }
    const nextTriggerConfig = canonicalizeTriggerConfig(triggerConfig);
    const triggerConfigIssue = validateFlowTriggerConfigIssue(triggerEvent, nextTriggerConfig);
    if (triggerConfigIssue) {
      setValidationError(formatTriggerConfigError(triggerConfigIssue));
      return;
    }
    // If a linked threshold input was cleared to empty (reverting to default), sync its matching
    // condition row back to the default so triggerConfig and conditions stay aligned.
    const linked = (FLOW_SCHEDULE_TRIGGER_EVENTS as readonly string[]).includes(triggerEvent)
      ? LINKED_THRESHOLD_CONDITION[triggerEvent as FlowScheduleTriggerEvent]
      : undefined;
    let effectiveConditionDrafts = conditionDrafts;
    if (
      linked &&
      !Object.prototype.hasOwnProperty.call(nextTriggerConfig, linked.configKey) &&
      lastSyncedThresholdRef.current !== null &&
      lastSyncedThresholdRef.current !== linked.defaultValue
    ) {
      const prevStr = String(lastSyncedThresholdRef.current);
      const defaultStr = String(linked.defaultValue);
      effectiveConditionDrafts = conditionDrafts.map((row) =>
        row.field === linked.field && row.op === linked.op && row.valueText.trim() === prevStr
          ? { ...row, valueText: defaultStr }
          : row,
      );
      setConditionDrafts(effectiveConditionDrafts);
      lastSyncedThresholdRef.current = linked.defaultValue;
    }
    const parsedConds = parseConditionDrafts(
      triggerEvent,
      combinator,
      effectiveConditionDrafts,
      nestedGroups,
    );
    if (!parsedConds.ok) {
      setValidationError(t(`builder.errors.${parsedConds.errorKey}` as never));
      return;
    }
    const normalizedSteps = normalizeStepsForSubmit(steps);
    const priorStepIds = new Set<string>();
    for (let i = 0; i < normalizedSteps.length; i += 1) {
      const step = normalizedSteps[i]!;
      if (!validateStepConfig(step, triggerEvent, priorStepIds)) {
        setValidationError(t('builder.errors.stepConfigRequired', { index: i + 1 }));
        return;
      }
      priorStepIds.add(step.id);
    }

    const trimmedDesc = description.trim();
    const nextDesc = trimmedDesc.length > 0 ? trimmedDesc : null;
    const nextEntity = legalEntityId || null;

    if (initial.mode === 'edit' && initial.flowId) {
      const initialConds: FlowConditions = {
        combinator: initial.conditions.combinator,
        rules: [
          ...initial.conditions.rules,
          ...initial.conditions.nestedGroups.map((g) => ({
            kind: 'group' as const,
            combinator: g.combinator,
            rules: [...g.rules],
          })),
        ],
      };
      const initialDesc = initial.description.trim().length > 0 ? initial.description.trim() : null;
      const initialTriggerConfig = canonicalizeTriggerConfig(initial.triggerConfig);
      const patch: FlowUpdateInput = { flowId: initial.flowId };
      if (trimmedName !== initial.name.trim()) patch.name = trimmedName;
      if (nextDesc !== initialDesc) patch.description = nextDesc;
      if (triggerType !== initial.triggerType) patch.triggerType = triggerType;
      if (triggerEvent !== initial.triggerEvent) patch.triggerEvent = triggerEvent;
      if (
        triggerEvent !== initial.triggerEvent ||
        JSON.stringify(nextTriggerConfig) !== JSON.stringify(initialTriggerConfig)
      ) {
        patch.triggerConfig = nextTriggerConfig;
      }
      if (JSON.stringify(parsedConds.conditions) !== JSON.stringify(initialConds)) {
        patch.conditions = parsedConds.conditions;
      }
      if (JSON.stringify(normalizedSteps) !== JSON.stringify(initial.steps)) {
        patch.steps = normalizedSteps;
      }
      if (nextEntity !== (initial.legalEntityId ?? null)) {
        patch.legalEntityId = nextEntity;
      }
      onSaveUpdate(patch);
    } else {
      onSaveCreate({
        name: trimmedName,
        ...(nextDesc !== null ? { description: nextDesc } : {}),
        ...(initial.templateKey ? { templateKey: initial.templateKey } : {}),
        triggerType,
        triggerEvent,
        ...(Object.keys(nextTriggerConfig).length > 0 ? { triggerConfig: nextTriggerConfig } : {}),
        conditions: parsedConds.conditions,
        steps: normalizedSteps,
        ...(nextEntity !== null ? { legalEntityId: nextEntity } : {}),
      });
    }
  }

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent closeLabel={common('close')} className="sm:max-w-2xl" data-testid="flow-builder-sheet">
        <SheetHeader>
          <SheetTitle>
            {initial.mode === 'edit' ? t('builder.editTitle') : t('builder.createTitle')}
          </SheetTitle>
          <SheetDescription>{t('builder.description')}</SheetDescription>
        </SheetHeader>

        <SheetBody className="space-y-5">
          {validationError && <ErrorText>{validationError}</ErrorText>}
          {saveError != null && <ErrorText>{errorMessage(saveError)}</ErrorText>}

          <div className="space-y-3">
            <Field id="flow-name" label={t('builder.nameLabel')}>
              {(ctrl) => (
                <Input
                  {...ctrl}
                  maxLength={120}
                  value={name}
                  placeholder={t('builder.namePlaceholder')}
                  onChange={(e) => setName(e.target.value)}
                />
              )}
            </Field>
            <Field id="flow-description" label={t('builder.descLabel')}>
              {(ctrl) => (
                <Textarea
                  {...ctrl}
                  rows={2}
                  maxLength={500}
                  value={description}
                  placeholder={t('builder.descPlaceholder')}
                  onChange={(e) => setDescription(e.target.value)}
                />
              )}
            </Field>
            {entities.length > 1 && (
              <Field id="flow-entity" label={t('builder.legalEntityLabel')}>
                {(ctrl) => (
                  <NativeSelect
                    {...ctrl}
                    className="w-full"
                    value={legalEntityId}
                    onChange={(e) => {
                      setLegalEntityId(e.target.value);
                      invalidateDryRun();
                    }}
                  >
                    <NativeSelectOption value="">{t('builder.allEntities')}</NativeSelectOption>
                    {entities.map((entity) => (
                      <NativeSelectOption key={entity.id} value={entity.id}>
                        {entity.name}
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                )}
              </Field>
            )}
          </div>

          <Card padding="md" className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Badge variant="brand">1</Badge>
                <h3 className="text-sm font-semibold text-foreground">{t('builder.triggerTitle')}</h3>
              </div>
              {triggerMeta.confidential && (
                <Badge variant="warning">{t('builder.confidentialTrigger')}</Badge>
              )}
            </div>
            <div className="grid gap-3 sm:grid-cols-2">
              <Field id="flow-trigger-type" label={t('builder.triggerTypeLabel')}>
                {(ctrl) => (
                  <NativeSelect
                    {...ctrl}
                    className="w-full"
                    value={triggerType}
                    disabled={initial.mode === 'create' || initial.triggerType === 'event'}
                    onChange={(e) => handleTriggerTypeChange(e.target.value as FlowTriggerType)}
                  >
                    <NativeSelectOption value="event">{t('triggerTypes.event')}</NativeSelectOption>
                    {initial.mode === 'edit' && initial.triggerType === 'schedule' && (
                      <NativeSelectOption value="schedule">{t('triggerTypes.schedule')}</NativeSelectOption>
                    )}
                  </NativeSelect>
                )}
              </Field>
              <Field id="flow-trigger-event" label={t('builder.triggerEventLabel')}>
                {(ctrl) => (
                  <NativeSelect
                    {...ctrl}
                    className="w-full"
                    value={triggerEvent}
                    onChange={(e) => handleTriggerEventChange(e.target.value as FlowTriggerEvent)}
                  >
                    {triggerOptions.map((ev) => (
                      <NativeSelectOption key={ev} value={ev}>
                        {t(`triggers.${flowI18nKey(ev)}` as never)}
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                )}
              </Field>
            </div>
            {triggerType === 'schedule' && (
              <TriggerConfigFields
                triggerEvent={triggerEvent}
                triggerConfig={triggerConfig}
                onChange={handleTriggerConfigChange}
              />
            )}
            {initial.mode === 'create' && (
              <p className="text-xs text-muted-foreground">{t('builder.scheduleFromTemplateHint')}</p>
            )}
          </Card>

          <Card padding="md" className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Badge variant="brand">2</Badge>
                <h3 className="text-sm font-semibold text-foreground">{t('builder.conditionsTitle')}</h3>
              </div>
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="min-h-11 md:min-h-8"
                disabled={conditionDrafts.length + nestedLeafCount >= FLOW_LIMITS.MAX_CONDITION_LEAVES || triggerMeta.fields.length === 0}
                data-testid="builder-add-condition-btn"
                onClick={addConditionRow}
              >
                {t('builder.addCondition')}
              </Button>
            </div>

            {nestedGroups.length > 0 && (
              <p className="rounded-lg border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
                {t('builder.nestedGroupsPreserved', { count: nestedGroups.length })}
              </p>
            )}

            {conditionDrafts.length === 0 && nestedGroups.length === 0 ? (
              <p className="text-xs text-muted-foreground">{t('builder.noConditionsHint')}</p>
            ) : (
              <div className="space-y-3">
                <div className="flex flex-wrap items-center gap-2">
                  <Label htmlFor="flow-combinator" className="text-xs text-muted-foreground">
                    {t('builder.combinatorLabel')}
                  </Label>
                  <NativeSelect
                    id="flow-combinator"
                    size="sm"
                    value={combinator}
                    onChange={(e) => {
                      setCombinator(e.target.value === 'or' ? 'or' : 'and');
                      invalidateDryRun();
                    }}
                  >
                    <NativeSelectOption value="and">{t('builder.combinatorAnd')}</NativeSelectOption>
                    <NativeSelectOption value="or">{t('builder.combinatorOr')}</NativeSelectOption>
                  </NativeSelect>
                </div>

                <div className="space-y-2">
                  {conditionDrafts.map((row, idx) => {
                    const fieldSpec = triggerMeta.fields.find((f) => f.key === row.field) ?? triggerMeta.fields[0];
                    const allowedOps = fieldSpec ? getAllowedOpsForFieldKind(fieldSpec.kind) : (['eq'] as const);
                    const needsValue = row.op !== 'is_set' && row.op !== 'is_empty';
                    return (
                      <div
                        key={`${row.field}-${idx}`}
                        className="grid gap-2 rounded-lg border border-border bg-muted/25 p-2.5 sm:grid-cols-[1fr_auto_1fr_auto]"
                        data-testid={`builder-condition-row-${idx}`}
                      >
                        <NativeSelect
                          aria-label={t('builder.conditionFieldAria')}
                          className="w-full"
                          size="sm"
                          value={row.field}
                          onChange={(e) => updateConditionRow(idx, { field: e.target.value })}
                        >
                          {triggerMeta.fields.map((f) => (
                            <NativeSelectOption key={f.key} value={f.key}>
                              {f.key}
                            </NativeSelectOption>
                          ))}
                        </NativeSelect>
                        <NativeSelect
                          aria-label={t('builder.conditionOpAria')}
                          className="w-full sm:w-auto"
                          size="sm"
                          value={row.op}
                          onChange={(e) => updateConditionRow(idx, { op: e.target.value as FlowConditionOp })}
                        >
                          {allowedOps.map((op) => (
                            <NativeSelectOption key={op} value={op}>
                              {t(`operators.${op}` as never)}
                            </NativeSelectOption>
                          ))}
                        </NativeSelect>
                        {needsValue ? (
                          fieldSpec?.kind === 'boolean' ? (
                            <NativeSelect
                              aria-label={t('builder.conditionValueAria')}
                              className="w-full"
                              size="sm"
                              value={row.valueText === 'false' ? 'false' : 'true'}
                              onChange={(e) => updateConditionRow(idx, { valueText: e.target.value })}
                            >
                              <NativeSelectOption value="true">{t('builder.boolTrue')}</NativeSelectOption>
                              <NativeSelectOption value="false">{t('builder.boolFalse')}</NativeSelectOption>
                            </NativeSelect>
                          ) : (
                            <Input
                              aria-label={t('builder.conditionValueAria')}
                              value={row.valueText}
                              placeholder={
                                fieldSpec?.kind === 'decimal'
                                  ? '10000000'
                                  : fieldSpec?.kind === 'number'
                                    ? '7'
                                    : t('builder.valuePlaceholder')
                              }
                              onChange={(e) => updateConditionRow(idx, { valueText: e.target.value })}
                            />
                          )
                        ) : (
                          <div className="flex items-center text-xs text-muted-foreground">
                            {t('builder.noValueNeeded')}
                          </div>
                        )}
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          className="min-h-11 max-md:min-w-11 text-destructive hover:text-destructive md:min-h-8"
                          aria-label={t('builder.removeConditionAria')}
                          onClick={() => removeConditionRow(idx)}
                        >
                          {t('builder.remove')}
                        </Button>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}
          </Card>

          <Card padding="md" className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Badge variant="brand">3</Badge>
                <h3 className="text-sm font-semibold text-foreground">
                  {t('builder.stepsTitle', { count: steps.length, max: FLOW_LIMITS.MAX_STEPS_PER_FLOW })}
                </h3>
              </div>
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="min-h-11 md:min-h-8"
                disabled={steps.length >= FLOW_LIMITS.MAX_STEPS_PER_FLOW}
                data-testid="builder-add-step-btn"
                onClick={addStep}
              >
                {t('builder.addStep')}
              </Button>
            </div>

            <div className="space-y-3">
              {steps.map((step, idx) => {
                const meta = FLOW_ACTION_CATALOG[step.actionType];
                return (
                  <div
                    key={step.id}
                    className="space-y-3 rounded-lg border border-border bg-muted/20 p-3"
                    data-testid={`builder-step-card-${idx}`}
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <Badge variant="outline">{t('builder.stepNumber', { index: idx + 1 })}</Badge>
                        {meta.mode === 'auto' && (
                          <Badge variant="success" data-testid={`step-guardrail-${idx}`}>
                            {t('guardrails.autoRunBadge', { risk: meta.risk })}
                          </Badge>
                        )}
                        {meta.mode === 'proposal' && (
                          <>
                            <Badge variant="proposal" data-testid={`step-guardrail-${idx}`}>
                              {t('guardrails.proposalBadge', { risk: meta.risk })}
                            </Badge>
                            <Badge variant="outline">
                              {meta.batchEligible ? t('guardrails.batchEligible') : t('guardrails.singleApprovalOnly')}
                            </Badge>
                          </>
                        )}
                        {meta.mode === 'ai' && (
                          <Badge variant="brand" data-testid={`step-guardrail-${idx}`}>
                            {t('guardrails.aiMeteredBadge')}
                          </Badge>
                        )}
                      </div>

                      <div className="flex items-center gap-1">
                        <Button
                          type="button"
                          variant="ghost"
                          size="xs"
                          className="max-md:min-h-11 max-md:min-w-11"
                          disabled={idx === 0}
                          aria-label={t('builder.moveUpAria')}
                          onClick={() => moveStep(idx, -1)}
                        >
                          ↑
                        </Button>
                        <Button
                          type="button"
                          variant="ghost"
                          size="xs"
                          className="max-md:min-h-11 max-md:min-w-11"
                          disabled={idx === steps.length - 1}
                          aria-label={t('builder.moveDownAria')}
                          onClick={() => moveStep(idx, 1)}
                        >
                          ↓
                        </Button>
                        <Button
                          type="button"
                          variant="ghost"
                          size="xs"
                          className="text-destructive hover:text-destructive max-md:min-h-11 max-md:min-w-11"
                          disabled={steps.length <= 1}
                          aria-label={t('builder.removeStepAria')}
                          onClick={() => removeStep(idx)}
                        >
                          {t('builder.remove')}
                        </Button>
                      </div>
                    </div>

                    <Field id={`step-${idx}-action`} label={t('builder.actionLabel')}>
                      {(ctrl) => (
                        <NativeSelect
                          {...ctrl}
                          className="w-full"
                          value={step.actionType}
                          onChange={(e) => changeStepAction(idx, e.target.value as FlowAllowedAction)}
                        >
                          <NativeSelectOptGroup label={t('builder.actionGroups.auto')}>
                            {FLOW_AUTO_RUN_ACTIONS.filter(
                              (act) =>
                                act !== 'kernel.calendar.leave_block_add' ||
                                triggerEvent === 'hr.leave.approved' ||
                                step.actionType === 'kernel.calendar.leave_block_add',
                            ).map((act) => (
                              <NativeSelectOption key={act} value={act}>
                                {t(`actions.${flowI18nKey(act)}` as never)}
                              </NativeSelectOption>
                            ))}
                          </NativeSelectOptGroup>
                          <NativeSelectOptGroup label={t('builder.actionGroups.proposal')}>
                            {BUILDER_EXECUTABLE_PROPOSAL_ACTIONS.map((act) => (
                              <NativeSelectOption key={act} value={act}>
                                {t(`actions.${flowI18nKey(act)}` as never)}
                              </NativeSelectOption>
                            ))}
                            {meta.mode === 'proposal' &&
                              !(BUILDER_EXECUTABLE_PROPOSAL_ACTIONS as readonly string[]).includes(step.actionType) && (
                                <NativeSelectOption value={step.actionType}>
                                  {t(`actions.${flowI18nKey(step.actionType)}` as never)}
                                </NativeSelectOption>
                              )}
                          </NativeSelectOptGroup>
                          <NativeSelectOptGroup label={t('builder.actionGroups.ai')}>
                            {FLOW_AI_ACTIONS.map((act) => (
                              <NativeSelectOption key={act} value={act}>
                                {t(`actions.${flowI18nKey(act)}` as never)}
                              </NativeSelectOption>
                            ))}
                          </NativeSelectOptGroup>
                        </NativeSelect>
                      )}
                    </Field>

                    {meta.mode === 'ai' && (
                      <Field id={`step-${idx}-fallback`} label={t('builder.aiFallbackLabel')}>
                        {(ctrl) => (
                          <NativeSelect
                            {...ctrl}
                            className="w-full"
                            value={step.onAiUnavailable ?? 'use_deterministic_fallback'}
                            onChange={(e) => {
                              const mode = e.target.value as FlowAiUnavailableMode;
                              setSteps((prev) =>
                                prev.map((s, i) => (i === idx ? { ...s, onAiUnavailable: mode } : s)),
                              );
                            }}
                          >
                            {FLOW_AI_UNAVAILABLE_MODES.map((mode) => (
                              <NativeSelectOption key={mode} value={mode}>
                                {t(`aiFallback.${mode}` as never)}
                              </NativeSelectOption>
                            ))}
                          </NativeSelect>
                        )}
                      </Field>
                    )}

                    <StepConfigFields
                      step={step}
                      index={idx}
                      triggerEvent={triggerEvent}
                      pickers={pickerData}
                      onConfigChange={(nextConfig) =>
                        setSteps((prev) =>
                          prev.map((s, i) => (i === idx ? { ...s, config: nextConfig } : s)),
                        )
                      }
                    />
                  </div>
                );
              })}
            </div>
          </Card>

          <div className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-xs text-muted-foreground">{t('builder.dryRunHint')}</p>
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="min-h-11 md:min-h-8"
                loading={dryRunLoading}
                disabled={dryRunLoading}
                data-testid="builder-dry-run-btn"
                onClick={() => void runPreview()}
              >
                {t('actionsUi.dryRun')}
              </Button>
            </div>
            {dryRunError != null && <ErrorText>{errorMessage(dryRunError)}</ErrorText>}
            {dryRunResult && <FlowDryRunPanel result={dryRunResult} steps={steps} />}
          </div>
        </SheetBody>

        <SheetFooter>
          <Button
            type="button"
            variant="outline"
            className="min-h-11 md:min-h-9"
            disabled={saving}
            onClick={() => onOpenChange(false)}
          >
            {common('cancel')}
          </Button>
          <Button
            type="button"
            className="min-h-11 md:min-h-9"
            loading={saving}
            disabled={saving}
            data-testid="builder-save-btn"
            onClick={handleSubmit}
          >
            {initial.mode === 'edit' ? t('builder.saveChanges') : t('builder.saveDraft')}
          </Button>
        </SheetFooter>
      </SheetContent>
    </Sheet>
  );
}
