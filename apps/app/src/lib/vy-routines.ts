// SPDX-License-Identifier: AGPL-3.0-only
// Pure helpers for Vy Routines Slice 3 UI (#13543, Refs #13366):
// timezone formatting, exact micro-USD string conversion, schedule preset <-> cron mapping,
// and coworker readiness resolution against COWORKER_ROSTER and org entitlements.
import {
  COWORKER_ROSTER,
  VY_ROUTINE_STARTER_KINDS,
  isValidIanaTimezone,
  type CoworkerKey,
  type CoworkerReadinessItem,
  type CoworkerReadinessState,
  type VyRoutineDomainReadKey,
  type VyRoutinePlanStep,
  type VyRoutineScheduleKind,
  type VyRoutineStarterDefinition,
  type VyRoutineStarterKind,
  type VyRoutineStepCoworker,
  type VyRoutineView,
} from '@ludy/kernel-contract';
import { FORMAT_LOCALE, type Locale } from '../i18n/locale.ts';
import type { CoworkerEntitlementView } from './coworker-chat.ts';

function resolveEntitlementState(
  entitlement: CoworkerEntitlementView | undefined,
  provisioningEnabled: boolean,
): 'off' | 'preparing' | 'active' | 'suspended' {
  if (!entitlement) return 'off';
  if (entitlement.status === 'active' && entitlement.externalAgentId && entitlement.externalGrantId) return 'active';
  if (entitlement.status === 'suspended') return 'suspended';
  if (entitlement.status === 'active' && (!entitlement.externalAgentId || !entitlement.externalGrantId)) return 'preparing';
  if (!provisioningEnabled && entitlement.externalAgentId && !entitlement.externalGrantId) return 'preparing';
  return 'off';
}

export const DEFAULT_ROUTINE_TIMEZONE = 'Asia/Ho_Chi_Minh';

export const COMMON_ROUTINE_TIMEZONES: readonly string[] = [
  'Asia/Ho_Chi_Minh',
  'Asia/Bangkok',
  'Asia/Singapore',
  'Asia/Tokyo',
  'UTC',
];

export interface RoutineStepPreset {
  readonly stepKey: string;
  readonly coworkerKey: VyRoutineStepCoworker;
  readonly domainRead: VyRoutineDomainReadKey;
  readonly actionKind: 'none' | 'review_task';
}

export const ROUTINE_STEP_PRESETS: readonly RoutineStepPreset[] = Object.freeze([
  { stepKey: 'vy_today', coworkerKey: 'gm', domainRead: 'today_summary', actionKind: 'none' },
  { stepKey: 'vy_weekly', coworkerKey: 'gm', domainRead: 'today_weekly', actionKind: 'none' },
  { stepKey: 'vy_projects', coworkerKey: 'gm', domainRead: 'projects_today', actionKind: 'review_task' },
  { stepKey: 'vy_signals', coworkerKey: 'gm', domainRead: 'signals_open', actionKind: 'none' },
  { stepKey: 'vy_hr_pulse', coworkerKey: 'gm', domainRead: 'hr_operations_pulse', actionKind: 'none' },
  { stepKey: 'ly_finance', coworkerKey: 'finance', domainRead: 'finance_overview', actionKind: 'none' },
  { stepKey: 'ly_receivables', coworkerKey: 'finance', domainRead: 'finance_receivables', actionKind: 'review_task' },
  { stepKey: 'ly_cash_risk', coworkerKey: 'finance', domainRead: 'finance_cash_risk', actionKind: 'none' },
  { stepKey: 'ly_month_close', coworkerKey: 'finance', domainRead: 'finance_month_close_status', actionKind: 'none' },
  { stepKey: 'ly_tax_calendar', coworkerKey: 'finance', domainRead: 'finance_tax_calendar_readiness', actionKind: 'none' },
  { stepKey: 'dy_sales', coworkerKey: 'sales', domainRead: 'crm_sales_week', actionKind: 'review_task' },
  { stepKey: 'uy_social', coworkerKey: 'marketing', domainRead: 'social_summary', actionKind: 'none' },
  { stepKey: 'uy_ads', coworkerKey: 'marketing', domainRead: 'ads_summary', actionKind: 'none' },
  { stepKey: 'vy_sign_ops', coworkerKey: 'gm', domainRead: 'sign_ops_pulse', actionKind: 'none' },
]);

export interface SchedulePresetInput {
  scheduleKind: VyRoutineScheduleKind;
  hour: number;
  minute: number;
  /** Day of week for weekly schedules: 1 (Mon) .. 6 (Sat), 0 (Sun). */
  weekday: number;
  /** Day of month for monthly schedules: 1 .. 28. */
  dayOfMonth: number;
  /** Raw 5-field cron expression when scheduleKind === 'custom_cron'. */
  customCron: string;
}

/**
 * Formats an ISO timestamp in the routine's IANA timezone (defaulting to Asia/Ho_Chi_Minh).
 */
export function formatRoutineDateTimeInTimezone(
  iso: string | null | undefined,
  timezone: string,
  locale: Locale,
): string {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const safeTz = isValidIanaTimezone(timezone) ? timezone : DEFAULT_ROUTINE_TIMEZONE;
  try {
    return new Intl.DateTimeFormat(FORMAT_LOCALE[locale], {
      timeZone: safeTz,
      day: '2-digit',
      month: '2-digit',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }).format(date);
  } catch {
    return date.toISOString();
  }
}

/**
 * Converts a non-negative integer micro-USD wire string (e.g. "12500") into an exact decimal
 * USD string (e.g. "0.0125") without JS floating-point arithmetic.
 */
export function formatMicroUsdToUsdString(microUsd: string | null | undefined): string {
  if (!microUsd || !/^\d+$/.test(microUsd)) return '0';
  const normalized = microUsd.replace(/^0+(?=\d)/, '');
  if (normalized === '0') return '0';
  const padded = normalized.padStart(7, '0');
  const whole = padded.slice(0, -6);
  const fraction = padded.slice(-6).replace(/0+$/, '');
  return fraction ? `${whole}.${fraction}` : whole;
}

/**
 * Extracts unique participating coworkers from a routine's coworkerPlan, always including Vy ('gm')
 * first when delegating to operational coworkers so users see Vy as the coordinator.
 */
export function extractRoutineCoworkers(plan: readonly VyRoutinePlanStep[]): VyRoutineStepCoworker[] {
  const seen = new Set<VyRoutineStepCoworker>();
  const out: VyRoutineStepCoworker[] = [];
  if (plan.length === 0) {
    return ['gm'];
  }
  seen.add('gm');
  out.push('gm');
  for (const step of plan) {
    if (!seen.has(step.coworkerKey)) {
      seen.add(step.coworkerKey);
      out.push(step.coworkerKey);
    }
  }
  return out;
}

export type AddOnCoworkerReadiness = 'active' | 'preparing' | 'unhired';

export function resolveCoworkerReadiness(
  coworkerKey: VyRoutineStepCoworker,
  entitlements: readonly CoworkerEntitlementView[],
  provisioningEnabled: boolean,
): AddOnCoworkerReadiness {
  if (coworkerKey === 'gm') return 'active';
  const match = entitlements.find((item) => item.coworkerKey === coworkerKey);
  const state = resolveEntitlementState(match, provisioningEnabled);
  if (state === 'active') return 'active';
  if (state === 'preparing') return 'preparing';
  return 'unhired';
}

export function findUnhiredAddOnCoworkers(
  coworkers: readonly VyRoutineStepCoworker[],
  entitlements: readonly CoworkerEntitlementView[],
  provisioningEnabled: boolean,
): VyRoutineStepCoworker[] {
  return coworkers.filter(
    (key) => key !== 'gm' && resolveCoworkerReadiness(key, entitlements, provisioningEnabled) !== 'active',
  );
}

/**
 * Resolves a coworker's live readiness state from `kernel.coworker.readiness.list`, falling back
 * to legacy org entitlements only when the live readiness query is unavailable.
 */
export function resolveLiveCoworkerReadinessState(
  coworkerKey: VyRoutineStepCoworker,
  liveItems: readonly CoworkerReadinessItem[] | undefined,
  fallbackEntitlements: readonly CoworkerEntitlementView[],
  provisioningEnabled: boolean,
): CoworkerReadinessState | null {
  if (coworkerKey === 'analytics') return null;
  if (liveItems !== undefined) {
    const match = liveItems.find((item) => item.coworkerKey === coworkerKey);
    return match ? match.state : null;
  }
  const legacy = resolveCoworkerReadiness(coworkerKey, fallbackEntitlements, provisioningEnabled);
  if (legacy === 'active') return 'active_ready';
  if (legacy === 'preparing') return 'provisioning';
  return 'unhired';
}

export function findUnavailableAddOnCoworkers(
  coworkers: readonly VyRoutineStepCoworker[],
  liveItems: readonly CoworkerReadinessItem[] | undefined,
  fallbackEntitlements: readonly CoworkerEntitlementView[],
  provisioningEnabled: boolean,
): VyRoutineStepCoworker[] {
  return coworkers.filter((key) => {
    if (key === 'gm') return false;
    const state = resolveLiveCoworkerReadinessState(key, liveItems, fallbackEntitlements, provisioningEnabled);
    return state !== null && state !== 'active_ready';
  });
}

export function coworkerReadinessBadgeVariant(
  state: CoworkerReadinessState,
): 'success' | 'warning' | 'outline' | 'destructive' | 'secondary' {
  switch (state) {
    case 'active_ready':
      return 'success';
    case 'provisioning':
    case 'billing_disabled':
      return 'warning';
    case 'kill_switched':
      return 'destructive';
    case 'app_disabled':
      return 'secondary';
    case 'unhired':
      return 'outline';
  }
}

const PERSISTED_STARTER_KINDS = new Set<string>(VY_ROUTINE_STARTER_KINDS);

export function resolveStarterPersistedKind(
  starter: Pick<VyRoutineStarterDefinition, 'starterKind' | 'persistedStarterKind'>,
): VyRoutineStarterKind {
  if (starter.persistedStarterKind) return starter.persistedStarterKind;
  return PERSISTED_STARTER_KINDS.has(starter.starterKind)
    ? (starter.starterKind as VyRoutineStarterKind)
    : 'custom';
}

export function isPrivateHrPulseStarter(
  starter: Pick<VyRoutineStarterDefinition, 'coworkerPlan'>,
): boolean {
  return starter.coworkerPlan.some((step) => step.domainRead === 'hr_operations_pulse');
}

export function isRoutineStarterActive(
  starter: Pick<VyRoutineStarterDefinition, 'starterKind' | 'persistedStarterKind' | 'coworkerPlan'>,
  routines: readonly Pick<VyRoutineView, 'status' | 'starterKind' | 'coworkerPlan' | 'ownerUserId'>[],
  currentUserId?: string | null,
): boolean {
  const persisted = resolveStarterPersistedKind(starter);
  if (persisted !== 'custom') {
    return routines.some((r) => r.status !== 'archived' && r.starterKind === persisted);
  }
  const hrPrivate = isPrivateHrPulseStarter(starter);
  const starterStepsSorted = starter.coworkerPlan
    .map((step) => `${step.coworkerKey}:${step.domainRead}`)
    .sort()
    .join(',');
  return routines.some((r) => {
    if (r.status === 'archived' || r.starterKind !== 'custom') return false;
    if (hrPrivate && currentUserId && r.ownerUserId?.toLowerCase() !== currentUserId.toLowerCase()) {
      return false;
    }
    if (r.coworkerPlan.length !== starter.coworkerPlan.length) return false;
    return (
      r.coworkerPlan
        .map((step) => `${step.coworkerKey}:${step.domainRead}`)
        .sort()
        .join(',') === starterStepsSorted
    );
  });
}

export function resolveCoworkerDisplayName(
  key: CoworkerKey,
  names?: Partial<Record<CoworkerKey, string>>,
): string {
  const custom = names?.[key]?.trim();
  if (custom) return custom;
  return COWORKER_ROSTER[key];
}

function clampInt(value: number, min: number, max: number, fallback: number): number {
  if (!Number.isFinite(value)) return fallback;
  const rounded = Math.trunc(value);
  if (rounded < min) return min;
  if (rounded > max) return max;
  return rounded;
}

export function buildScheduleCronFromPreset(input: SchedulePresetInput): {
  scheduleKind: VyRoutineScheduleKind;
  scheduleCron: string | null;
} {
  if (input.scheduleKind === 'manual') {
    return { scheduleKind: 'manual', scheduleCron: null };
  }
  if (input.scheduleKind === 'custom_cron') {
    return { scheduleKind: 'custom_cron', scheduleCron: input.customCron.trim() };
  }
  const hour = clampInt(input.hour, 0, 23, 8);
  const minute = clampInt(input.minute, 0, 59, 0);
  if (input.scheduleKind === 'daily') {
    return { scheduleKind: 'daily', scheduleCron: `${minute} ${hour} * * *` };
  }
  if (input.scheduleKind === 'weekdays') {
    return { scheduleKind: 'weekdays', scheduleCron: `${minute} ${hour} * * 1-5` };
  }
  if (input.scheduleKind === 'weekly') {
    const weekday = clampInt(input.weekday, 0, 6, 1);
    return { scheduleKind: 'weekly', scheduleCron: `${minute} ${hour} * * ${weekday}` };
  }
  const dom = clampInt(input.dayOfMonth, 1, 28, 1);
  return { scheduleKind: 'monthly', scheduleCron: `${minute} ${hour} ${dom} * *` };
}

export function parseSchedulePresetFromRoutine(
  routine: Pick<VyRoutineView, 'scheduleKind' | 'scheduleCron'>,
): SchedulePresetInput {
  const fallback: SchedulePresetInput = {
    scheduleKind: routine.scheduleKind,
    hour: 8,
    minute: 0,
    weekday: 1,
    dayOfMonth: 1,
    customCron: routine.scheduleCron ?? '0 8 * * 1-5',
  };
  if (routine.scheduleKind === 'manual' || !routine.scheduleCron) return fallback;
  const parts = routine.scheduleCron.trim().split(/\s+/);
  if (parts.length !== 5) {
    return { ...fallback, scheduleKind: 'custom_cron', customCron: routine.scheduleCron };
  }
  const [minStr, hourStr, domStr, monthStr, dowStr] = parts as [string, string, string, string, string];
  const exactMin = /^\d{1,2}$/.test(minStr) && Number(minStr) >= 0 && Number(minStr) <= 59;
  const exactHour = /^\d{1,2}$/.test(hourStr) && Number(hourStr) >= 0 && Number(hourStr) <= 23;
  const monthWild = monthStr === '*';
  const minute = exactMin ? Number(minStr) : 0;
  const hour = exactHour ? Number(hourStr) : 8;

  // Preserve non-preset cron expressions losslessly by opening them in custom_cron mode.
  if (!exactMin || !exactHour || !monthWild || routine.scheduleKind === 'custom_cron') {
    return { ...fallback, scheduleKind: 'custom_cron', hour, minute, customCron: routine.scheduleCron };
  }
  if (routine.scheduleKind === 'daily' && domStr === '*' && dowStr === '*') {
    return { scheduleKind: 'daily', hour, minute, weekday: 1, dayOfMonth: 1, customCron: routine.scheduleCron };
  }
  if (routine.scheduleKind === 'weekdays' && domStr === '*' && dowStr === '1-5') {
    return { scheduleKind: 'weekdays', hour, minute, weekday: 1, dayOfMonth: 1, customCron: routine.scheduleCron };
  }
  if (routine.scheduleKind === 'weekly' && domStr === '*' && /^[0-7]$/.test(dowStr)) {
    const weekday = Number(dowStr) === 7 ? 0 : Number(dowStr);
    return { scheduleKind: 'weekly', hour, minute, weekday, dayOfMonth: 1, customCron: routine.scheduleCron };
  }
  if (
    routine.scheduleKind === 'monthly' &&
    /^\d{1,2}$/.test(domStr) &&
    Number(domStr) >= 1 &&
    Number(domStr) <= 28 &&
    dowStr === '*'
  ) {
    return {
      scheduleKind: 'monthly',
      hour,
      minute,
      weekday: 1,
      dayOfMonth: Number(domStr),
      customCron: routine.scheduleCron,
    };
  }
  return { ...fallback, scheduleKind: 'custom_cron', hour, minute, customCron: routine.scheduleCron };
}
