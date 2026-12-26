// SPDX-License-Identifier: AGPL-3.0-only
// Pure TS models, RBAC gating, query keys, input builders, Action Feed routing, decimal-safe
// formatters, error classifiers, and 100% deterministic Ly executive digest fallback (issue #9663).

import type { LudyClient } from '@ludy/client';
import type { MessageKey, Translate } from '../../i18n.ts';
import { formatDateShort, formatMoney, type Locale } from '../approvals/format.ts';
import { readErrorCodeAndStatus } from '../approvals/model.ts';
import type { OrgRole } from '../conversations/model.ts';
import { formatHrMoneyOrZero, normalizeHrCurrency, resolveHrCurrency } from './currency.ts';
import {
  classifyHrActionError,
  formatDecimalString,
  hrFailureMessageKey,
  vietnamTodayDate,
  type HrActionFailureReason,
} from './model.ts';

export type HrActionFeedInput = Parameters<LudyClient['hr']['today']['actionFeed']>[0];
export type HrActionFeedResult = Awaited<ReturnType<LudyClient['hr']['today']['actionFeed']>>;
export type HrActionFeedItem = HrActionFeedResult['items'][number];
export type HrActionFeedItemId = HrActionFeedItem['id'];
export type HrActionFeedBucket = HrActionFeedItem['bucket'];
export type HrActionFeedSeverity = HrActionFeedItem['severity'];
export type HrActionFeedBriefBullet = HrActionFeedResult['weeklyBrief'][number];
export type HrActionFeedBriefKey = HrActionFeedBriefBullet['key'];

export type HrExecutiveDashboardInput = Parameters<LudyClient['hr']['executive']['dashboard']>[0];
export type HrExecutiveDashboardResult = Awaited<
  ReturnType<LudyClient['hr']['executive']['dashboard']>
>;
export type HrExecutiveKpis = HrExecutiveDashboardResult['kpis'];
export type HrExecutiveDepartmentSummary = HrExecutiveDashboardResult['departments'][number];
export type HrExecutiveRunStatus = NonNullable<HrExecutiveKpis['latestPayrollStatus']>;

export type HrExecutiveDigestInput = Parameters<LudyClient['hr']['executive']['digest']>[0];
export type HrExecutiveDigestResult = Awaited<ReturnType<LudyClient['hr']['executive']['digest']>>;
export type HrExecutiveDigestAiReason = HrExecutiveDigestResult['ai']['reason'];

export const HR_OPS_PILLS = ['pulse', 'payroll-close', 'recruiting'] as const;
export type HrOpsPill = (typeof HR_OPS_PILLS)[number];

export const HR_ACTION_FEED_WINDOW_MIN = 1;
export const HR_ACTION_FEED_WINDOW_MAX = 60;
export const HR_ACTION_FEED_WINDOW_DEFAULT = 30;
export const HR_ACTION_FEED_WINDOW_PRESETS = [7, 30, 60] as const;

export const HR_ACTION_FEED_FILTER_BUCKETS = [
  'total',
  'overdue',
  'within_7d',
  'days_8_15',
  'days_16_30',
  'attention',
] as const;
export type HrActionFeedFilterBucket = (typeof HR_ACTION_FEED_FILTER_BUCKETS)[number];

export const HR_EXECUTIVE_WINDOW_MONTHS = [6, 12] as const;
export type HrExecutiveWindowMonths = (typeof HR_EXECUTIVE_WINDOW_MONTHS)[number];

const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

/**
 * Strictly gates the 'hr-ops' sub-tab and its RPCs to organization owners and admins
 * (works even when employee profile is unlinked; never visible to member or viewer).
 */
export function canOpenHrOpsSubTab(role: OrgRole): boolean {
  return role === 'owner' || role === 'admin';
}

export function hrOpsActionFeedScopeKey(serverUrl: string, orgSlug: string) {
  return ['hr', 'ops-action-feed', serverUrl, orgSlug] as const;
}

export function hrOpsTodayWatchesScopeKey(serverUrl: string, orgSlug: string) {
  return ['hr', 'ops-today-watches', serverUrl, orgSlug] as const;
}

export function hrOpsTodayWatchesQueryKey(
  serverUrl: string,
  orgSlug: string,
  userId: string | null,
) {
  return ['hr', 'ops-today-watches', serverUrl, orgSlug, userId ?? ''] as const;
}

export function hrOpsTodayLeaveWatchesScopeKey(serverUrl: string, orgSlug: string) {
  return ['hr', 'ops-today-leave-watches', serverUrl, orgSlug] as const;
}

export function hrOpsTodayLeaveWatchesQueryKey(
  serverUrl: string,
  orgSlug: string,
  userId: string | null,
) {
  return ['hr', 'ops-today-leave-watches', serverUrl, orgSlug, userId ?? ''] as const;
}

export function hrOpsTodayAttendanceWatchesScopeKey(serverUrl: string, orgSlug: string) {
  return ['hr', 'ops-today-attendance-watches', serverUrl, orgSlug] as const;
}

export function hrOpsTodayAttendanceWatchesQueryKey(
  serverUrl: string,
  orgSlug: string,
  userId: string | null,
) {
  return ['hr', 'ops-today-attendance-watches', serverUrl, orgSlug, userId ?? ''] as const;
}

export function hrOpsTodayRecruitingWatchesScopeKey(serverUrl: string, orgSlug: string) {
  return ['hr', 'ops-today-recruiting-watches', serverUrl, orgSlug] as const;
}

export function hrOpsTodayRecruitingWatchesQueryKey(
  serverUrl: string,
  orgSlug: string,
  userId: string | null,
) {
  return ['hr', 'ops-today-recruiting-watches', serverUrl, orgSlug, userId ?? ''] as const;
}

export function hrOpsActionFeedQueryKey(
  serverUrl: string,
  orgSlug: string,
  userId: string | null,
  windowDays: number,
  legalEntityId = '',
) {
  return [
    'hr',
    'ops-action-feed',
    serverUrl,
    orgSlug,
    userId ?? '',
    windowDays,
    legalEntityId,
  ] as const;
}

export function hrOpsExecutiveScopeKey(serverUrl: string, orgSlug: string) {
  return ['hr', 'ops-executive', serverUrl, orgSlug] as const;
}

export function hrOpsExecutiveQueryKey(
  serverUrl: string,
  orgSlug: string,
  userId: string | null,
  months: HrExecutiveWindowMonths,
  legalEntityId = '',
  asOfMonth = '',
) {
  return [
    'hr',
    'ops-executive',
    serverUrl,
    orgSlug,
    userId ?? '',
    months,
    legalEntityId,
    asOfMonth,
  ] as const;
}

export type OpsPulseFailureReason = HrActionFailureReason | 'validation' | 'rate-limited';

export function classifyOpsPulseError(error: unknown): {
  reason: OpsPulseFailureReason;
  code: string | null;
  status: number | null;
  message: string;
} {
  const base = classifyHrActionError(error);
  if (
    base.reason === 'kernel-step-up' ||
    base.reason === 'auth' ||
    base.reason === 'module-disabled'
  ) {
    return base;
  }
  const { code, status, message } = readErrorCodeAndStatus(error);
  if (code === 'RATE_LIMITED' || status === 429) {
    return { reason: 'rate-limited', code, status, message };
  }
  if (code === 'VALIDATION' || status === 422) {
    return { reason: 'validation', code, status, message };
  }
  return base;
}

export function opsPulseFailureMessageKey(reason: OpsPulseFailureReason): MessageKey {
  switch (reason) {
    case 'forbidden':
      return 'hr.ops.error.forbidden';
    case 'validation':
      return 'hr.ops.error.validation';
    case 'rate-limited':
      return 'hr.ops.error.rateLimited';
    case 'refused':
      return 'hr.ops.error.generic';
    default:
      return hrFailureMessageKey(reason);
  }
}

function cleanOptionalId(raw: string | null | undefined): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function cleanOptionalMonth(raw: string | null | undefined): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  return MONTH_RE.test(trimmed) ? trimmed : undefined;
}

export function clampActionFeedWindowDays(raw: number | null | undefined): number {
  if (raw === null || raw === undefined || !Number.isFinite(raw)) {
    return HR_ACTION_FEED_WINDOW_DEFAULT;
  }
  const truncated = Math.trunc(raw);
  if (truncated < HR_ACTION_FEED_WINDOW_MIN) return HR_ACTION_FEED_WINDOW_MIN;
  if (truncated > HR_ACTION_FEED_WINDOW_MAX) return HR_ACTION_FEED_WINDOW_MAX;
  return truncated;
}

export function buildHrActionFeedInput(params?: {
  legalEntityId?: string | null;
  windowDays?: number | null;
}): HrActionFeedInput {
  const legalEntityId = cleanOptionalId(params?.legalEntityId);
  const windowDays = clampActionFeedWindowDays(params?.windowDays);
  return {
    ...(legalEntityId ? { legalEntityId } : {}),
    windowDays,
  };
}

export function buildHrExecutiveDashboardInput(params?: {
  legalEntityId?: string | null;
  months?: HrExecutiveWindowMonths | null;
  asOfMonth?: string | null;
}): HrExecutiveDashboardInput {
  const legalEntityId = cleanOptionalId(params?.legalEntityId);
  const months: HrExecutiveWindowMonths = params?.months === 12 ? 12 : 6;
  const asOfMonth = cleanOptionalMonth(params?.asOfMonth);
  return {
    ...(legalEntityId ? { legalEntityId } : {}),
    months,
    ...(asOfMonth ? { asOfMonth } : {}),
  };
}

export function buildHrExecutiveDigestInput(params: {
  legalEntityId?: string | null;
  months?: HrExecutiveWindowMonths | null;
  asOfMonth?: string | null;
  lang: Locale;
}): HrExecutiveDigestInput {
  const legalEntityId = cleanOptionalId(params.legalEntityId);
  const months: HrExecutiveWindowMonths = params.months === 12 ? 12 : 6;
  const asOfMonth = cleanOptionalMonth(params.asOfMonth);
  const lang: Locale = params.lang === 'en' ? 'en' : 'vi';
  return {
    ...(legalEntityId ? { legalEntityId } : {}),
    months,
    ...(asOfMonth ? { asOfMonth } : {}),
    lang,
  };
}

export function matchesActionFeedBucket(
  bucket: HrActionFeedBucket,
  filter: HrActionFeedFilterBucket,
): boolean {
  if (filter === 'total') return true;
  return bucket === filter;
}

export function countForActionFeedBucket(
  counts: HrActionFeedResult['bucketCounts'] | null | undefined,
  filter: HrActionFeedFilterBucket,
): number {
  if (!counts) return 0;
  return counts[filter];
}

export function filterActionFeedItems<T extends { bucket: HrActionFeedBucket }>(
  items: readonly T[],
  filter: HrActionFeedFilterBucket,
): T[] {
  return items.filter((item) => matchesActionFeedBucket(item.bucket, filter));
}

export function actionFeedSeverityTone(severity: HrActionFeedSeverity): 'danger' | 'warn' | 'info' {
  if (severity === 'critical') return 'danger';
  if (severity === 'warn') return 'warn';
  return 'info';
}

export function actionFeedSeverityMessageKey(severity: HrActionFeedSeverity): MessageKey {
  switch (severity) {
    case 'critical':
      return 'hr.ops.feed.severity.critical';
    case 'warn':
      return 'hr.ops.feed.severity.warn';
    case 'info':
      return 'hr.ops.feed.severity.info';
  }
}

export function actionFeedBucketFilterMessageKey(bucket: HrActionFeedFilterBucket): MessageKey {
  switch (bucket) {
    case 'total':
      return 'hr.ops.feed.buckets.total';
    case 'overdue':
      return 'hr.ops.feed.buckets.overdue';
    case 'within_7d':
      return 'hr.ops.feed.buckets.within_7d';
    case 'days_8_15':
      return 'hr.ops.feed.buckets.days_8_15';
    case 'days_16_30':
      return 'hr.ops.feed.buckets.days_16_30';
    case 'attention':
      return 'hr.ops.feed.buckets.attention';
  }
}

export function actionFeedBucketBadgeMessageKey(bucket: HrActionFeedBucket): MessageKey {
  switch (bucket) {
    case 'overdue':
      return 'hr.ops.feed.badges.overdue';
    case 'within_7d':
      return 'hr.ops.feed.badges.within_7d';
    case 'days_8_15':
      return 'hr.ops.feed.badges.days_8_15';
    case 'days_16_30':
      return 'hr.ops.feed.badges.days_16_30';
    case 'attention':
      return 'hr.ops.feed.badges.attention';
  }
}

export const HR_GUIDED_PAYROLL_WATCH_IDS = [
  'hr-guided-payroll-ready-to-review',
  'hr-guided-payroll-payslips-unpublished',
] as const;
export type HrGuidedPayrollWatchId = (typeof HR_GUIDED_PAYROLL_WATCH_IDS)[number];

export const HR_JOB_PAY_CHANGE_WATCH_IDS = [
  'hr-job-pay-change-pending-approval',
  'hr-job-pay-change-scheduled-due',
] as const;
export type HrJobPayChangeWatchId = (typeof HR_JOB_PAY_CHANGE_WATCH_IDS)[number];

export const HR_LEAVE_CALENDAR_WATCH_IDS = [
  'hr-leave-overlap-risk',
  'hr-leave-pending-overdue',
] as const;
export type HrLeaveCalendarWatchId = (typeof HR_LEAVE_CALENDAR_WATCH_IDS)[number];

export const HR_ATTENDANCE_WORKBENCH_WATCH_IDS = [
  'hr-attendance-exceptions-pending',
  'hr-attendance-pre-payroll-unfrozen',
] as const;
export type HrAttendanceWorkbenchWatchId = (typeof HR_ATTENDANCE_WORKBENCH_WATCH_IDS)[number];

export const HR_RECRUITING_PIPELINE_WATCH_IDS = [
  'hr-recruiting-sla-bottleneck',
  'hr-recruiting-offer-ready-to-hire',
] as const;
export type HrRecruitingPipelineWatchId = (typeof HR_RECRUITING_PIPELINE_WATCH_IDS)[number];
export type HrRecruitingWatchFocus = 'bottleneck' | 'offer_ready';

export type HrActionFeedDisplayItemId =
  | HrActionFeedItemId
  | HrGuidedPayrollWatchId
  | HrJobPayChangeWatchId
  | HrLeaveCalendarWatchId
  | HrAttendanceWorkbenchWatchId
  | HrRecruitingPipelineWatchId;

export type HrActionFeedDisplayItem = Omit<HrActionFeedItem, 'id' | 'category'> & {
  id: HrActionFeedDisplayItemId;
  category?: HrActionFeedItem['category'];
};

export type HrTodayWatchSourceItem = {
  id: string;
  app?: string;
  count?: number;
  severity?: 'info' | 'warn' | 'block';
  dueAt?: string;
  href?: string;
};

/**
 * Projects Stage 43 Job & Pay Change watches emitted by `hr.today` (`today.list`) into
 * Action Feed display rows so Ops Pulse exposes 1-tap shortcuts into the mobile Job & Pay
 * Change queue without altering `HR_OPS_PILLS` or backend `hr.today.actionFeed` contracts.
 */
export function projectJobPayChangeTodayWatches(
  todayItems: readonly HrTodayWatchSourceItem[] | null | undefined,
  todayIso: string = vietnamTodayDate(),
): HrActionFeedDisplayItem[] {
  if (!todayItems || todayItems.length === 0) return [];
  const watches: HrActionFeedDisplayItem[] = [];
  for (const raw of todayItems) {
    if (
      raw.id !== 'hr-job-pay-change-pending-approval' &&
      raw.id !== 'hr-job-pay-change-scheduled-due'
    ) {
      continue;
    }
    const count =
      typeof raw.count === 'number' && Number.isFinite(raw.count) && raw.count > 0
        ? Math.trunc(raw.count)
        : 0;
    if (count <= 0) continue;
    const dueDate =
      typeof raw.dueAt === 'string' && /^\d{4}-\d{2}-\d{2}/.test(raw.dueAt)
        ? raw.dueAt.slice(0, 10)
        : null;
    const severity: HrActionFeedSeverity =
      raw.severity === 'block' ? 'critical' : raw.severity === 'info' ? 'info' : 'warn';
    const bucket: HrActionFeedBucket =
      raw.id === 'hr-job-pay-change-scheduled-due'
        ? dueDate && dueDate < todayIso
          ? 'overdue'
          : 'within_7d'
        : 'attention';
    watches.push({
      id: raw.id,
      bucket,
      severity,
      count,
      dueDate,
      daysRemaining: null,
      href:
        raw.href ??
        (raw.id === 'hr-job-pay-change-pending-approval'
          ? '/hr/employees?tab=approvals&section=job_pay_changes'
          : '/hr/employees?tab=directory&filter=scheduled_changes'),
    });
  }
  return watches;
}

/**
 * Projects Stage 44 Team Leave Calendar watches emitted by `hr.today` (`today.list`) into
 * Action Feed display rows without altering `HR_OPS_PILLS` or Stage 43 Job & Pay Change watches.
 */
export function projectLeaveCalendarTodayWatches(
  todayItems: readonly HrTodayWatchSourceItem[] | null | undefined,
  todayIso: string = vietnamTodayDate(),
): HrActionFeedDisplayItem[] {
  if (!todayItems || todayItems.length === 0) return [];
  const watches: HrActionFeedDisplayItem[] = [];
  for (const raw of todayItems) {
    if (raw.id !== 'hr-leave-overlap-risk' && raw.id !== 'hr-leave-pending-overdue') {
      continue;
    }
    const count =
      typeof raw.count === 'number' && Number.isFinite(raw.count) && raw.count > 0
        ? Math.trunc(raw.count)
        : 0;
    if (count <= 0) continue;
    const dueDate =
      typeof raw.dueAt === 'string' && /^\d{4}-\d{2}-\d{2}/.test(raw.dueAt)
        ? raw.dueAt.slice(0, 10)
        : null;
    const severity: HrActionFeedSeverity =
      raw.severity === 'block' ? 'critical' : raw.severity === 'info' ? 'info' : 'warn';
    const bucket: HrActionFeedBucket =
      raw.id === 'hr-leave-pending-overdue'
        ? 'overdue'
        : dueDate && dueDate <= todayIso
          ? 'overdue'
          : 'within_7d';
    watches.push({
      id: raw.id,
      bucket,
      severity,
      count,
      dueDate,
      daysRemaining: null,
      href:
        raw.href ??
        (raw.id === 'hr-leave-overlap-risk'
          ? '/hr/attendance?tab=approvals&view=leave-calendar'
          : '/hr/attendance?tab=approvals&view=leave-calendar&filter=overdue'),
    });
  }
  return watches;
}

/**
 * Projects Stage 45 Time & OT Exception Workbench watches emitted by `hr.today` (`today.list`)
 * into Action Feed display rows (preserving month-rollover `&month=YYYY-MM` hrefs) without
 * altering `HR_OPS_PILLS` or Stage 43/44 watches.
 */
export function projectAttendanceWorkbenchTodayWatches(
  todayItems: readonly HrTodayWatchSourceItem[] | null | undefined,
): HrActionFeedDisplayItem[] {
  if (!todayItems || todayItems.length === 0) return [];
  const watches: HrActionFeedDisplayItem[] = [];
  for (const raw of todayItems) {
    if (
      raw.id !== 'hr-attendance-exceptions-pending' &&
      raw.id !== 'hr-attendance-pre-payroll-unfrozen'
    ) {
      continue;
    }
    const count =
      typeof raw.count === 'number' && Number.isFinite(raw.count) && raw.count > 0
        ? Math.trunc(raw.count)
        : 0;
    if (count <= 0) continue;
    const dueDate =
      typeof raw.dueAt === 'string' && /^\d{4}-\d{2}-\d{2}/.test(raw.dueAt)
        ? raw.dueAt.slice(0, 10)
        : null;
    const severity: HrActionFeedSeverity =
      raw.severity === 'block' ? 'critical' : raw.severity === 'info' ? 'info' : 'warn';
    const bucket: HrActionFeedBucket =
      raw.id === 'hr-attendance-pre-payroll-unfrozen'
        ? severity === 'critical'
          ? 'overdue'
          : 'within_7d'
        : 'attention';
    watches.push({
      id: raw.id,
      bucket,
      severity,
      count,
      dueDate,
      daysRemaining: null,
      href:
        raw.href ??
        (raw.id === 'hr-attendance-exceptions-pending'
          ? '/hr/attendance?view=exceptions'
          : '/hr/attendance?view=exceptions&focus=freeze'),
    });
  }
  return watches;
}

/**
 * Projects the two Stage 46 recruiting watches emitted by `hr.today` (`today.list`) into Action Feed
 * display rows. They hold counts only, never a candidate name, and leave `HR_OPS_PILLS` unchanged.
 */
export function projectRecruitingPipelineTodayWatches(
  todayItems: readonly HrTodayWatchSourceItem[] | null | undefined,
): HrActionFeedDisplayItem[] {
  if (!todayItems || todayItems.length === 0) return [];
  const watches: HrActionFeedDisplayItem[] = [];
  for (const raw of todayItems) {
    if (
      raw.id !== 'hr-recruiting-sla-bottleneck' &&
      raw.id !== 'hr-recruiting-offer-ready-to-hire'
    ) {
      continue;
    }
    const count =
      typeof raw.count === 'number' && Number.isFinite(raw.count) && raw.count > 0
        ? Math.trunc(raw.count)
        : 0;
    if (count <= 0) continue;
    const severity: HrActionFeedSeverity =
      raw.severity === 'block' ? 'critical' : raw.severity === 'info' ? 'info' : 'warn';
    const bucket: HrActionFeedBucket =
      raw.id === 'hr-recruiting-sla-bottleneck'
        ? 'attention'
        : severity === 'critical'
          ? 'overdue'
          : 'within_7d';
    watches.push({
      id: raw.id,
      bucket,
      severity,
      count,
      dueDate: null,
      daysRemaining: null,
      href:
        raw.href ??
        (raw.id === 'hr-recruiting-sla-bottleneck'
          ? '/hr/recruiting?view=board&focus=bottleneck'
          : '/hr/recruiting?view=board&stage=offer'),
    });
  }
  return watches;
}

export function mergeActionFeedWithJobPayWatches(
  feedItems: readonly HrActionFeedItem[],
  bucketCounts: HrActionFeedResult['bucketCounts'] | null | undefined,
  watchItems: readonly HrActionFeedDisplayItem[],
): {
  items: HrActionFeedDisplayItem[];
  bucketCounts: HrActionFeedResult['bucketCounts'];
} {
  const baseCounts: HrActionFeedResult['bucketCounts'] = bucketCounts
    ? { ...bucketCounts }
    : {
        total: 0,
        overdue: 0,
        within_7d: 0,
        days_8_15: 0,
        days_16_30: 0,
        attention: 0,
      };
  if (watchItems.length === 0) {
    return { items: [...feedItems], bucketCounts: baseCounts };
  }
  const existingIds = new Set<string>(feedItems.map((it) => it.id));
  const extra: HrActionFeedDisplayItem[] = [];
  for (const w of watchItems) {
    if (existingIds.has(w.id)) continue;
    existingIds.add(w.id);
    extra.push(w);
    baseCounts.total += w.count;
    baseCounts[w.bucket] += w.count;
  }
  return {
    items: [...extra, ...feedItems],
    bucketCounts: baseCounts,
  };
}

export function actionFeedItemTitleKey(id: HrActionFeedDisplayItemId): MessageKey {
  switch (id) {
    case 'probation-overdue':
      return 'hr.ops.feed.items.probation-overdue';
    case 'probation-upcoming':
      return 'hr.ops.feed.items.probation-upcoming';
    case 'contract-renewal-overdue':
      return 'hr.ops.feed.items.contract-renewal-overdue';
    case 'contract-renewal-upcoming':
      return 'hr.ops.feed.items.contract-renewal-upcoming';
    case 'certificates-overdue':
      return 'hr.ops.feed.items.certificates-overdue';
    case 'certificates-upcoming':
      return 'hr.ops.feed.items.certificates-upcoming';
    case 'work-permits-overdue':
      return 'hr.ops.feed.items.work-permits-overdue';
    case 'work-permits-upcoming':
      return 'hr.ops.feed.items.work-permits-upcoming';
    case 'leave-carryover-overdue':
      return 'hr.ops.feed.items.leave-carryover-overdue';
    case 'leave-carryover-upcoming':
      return 'hr.ops.feed.items.leave-carryover-upcoming';
    case 'pending-approvals':
      return 'hr.ops.feed.items.pending-approvals';
    case 'pending-approvals-l1':
      return 'hr.ops.feed.items.pending-approvals-l1';
    case 'draft-payroll-runs':
      return 'hr.ops.feed.items.draft-payroll-runs';
    case 'open-appraisal-cycles':
      return 'hr.ops.feed.items.open-appraisal-cycles';
    case 'missing-onboarding-docs':
      return 'hr.ops.feed.items.missing-onboarding-docs';
    case 'unreturned-offboarding-assets':
      return 'hr.ops.feed.items.unreturned-offboarding-assets';
    case 'pending-pit-forms':
      return 'hr.ops.feed.items.pending-pit-forms';
    case 'pli-01-window':
      return 'hr.ops.feed.items.pli-01-window';
    case 'shift-understaffed':
      return 'hr.ops.feed.items.shift-understaffed';
    case 'overtime-cap-risk':
      return 'hr.ops.feed.items.overtime-cap-risk';
    case 'kiosk-offline-pending':
      return 'hr.ops.feed.items.kiosk-offline-pending';
    case 'kiosk-anomaly-review':
      return 'hr.ops.feed.items.kiosk-anomaly-review';
    case 'chuyen-can-near-miss':
      return 'hr.ops.feed.items.chuyen-can-near-miss';
    case 'branch-cost-spike':
      return 'hr.ops.feed.items.branch-cost-spike';
    case 'staff-expense-pending':
      return 'hr.ops.feed.items.staff-expense-pending';
    case 'petty-cash-cap-warning':
      return 'hr.ops.feed.items.petty-cash-cap-warning';
    case 'commission-pending-approval':
      return 'hr.ops.feed.items.commission-pending-approval';
    case 'commission-clawback-review':
      return 'hr.ops.feed.items.commission-clawback-review';
    case 'payroll-budget-overrun':
      return 'hr.ops.feed.items.payroll-budget-overrun';
    case 'hiring-budget-alert':
      return 'hr.ops.feed.items.hiring-budget-alert';
    case 'global-payroll-draft-open':
      return 'hr.ops.feed.items.global-payroll-draft-open';
    case 'global-payroll-missing-payout-details':
      return 'hr.ops.feed.items.global-payroll-missing-payout-details';
    case 'hr-onboarding-missing-payroll-fields':
      return 'hr.ops.feed.items.hr-onboarding-missing-payroll-fields';
    case 'hr-self-onboarding-pending-review':
      return 'hr.ops.feed.items.hr-self-onboarding-pending-review';
    case 'hr-guided-payroll-ready-to-review':
      return 'hr.ops.feed.items.hr-guided-payroll-ready-to-review';
    case 'hr-guided-payroll-payslips-unpublished':
      return 'hr.ops.feed.items.hr-guided-payroll-payslips-unpublished';
    case 'hr-job-pay-change-pending-approval':
      return 'hr.ops.feed.items.hr-job-pay-change-pending-approval';
    case 'hr-job-pay-change-scheduled-due':
      return 'hr.ops.feed.items.hr-job-pay-change-scheduled-due';
    case 'hr-leave-overlap-risk':
      return 'hr.ops.feed.items.hr-leave-overlap-risk';
    case 'hr-leave-pending-overdue':
      return 'hr.ops.feed.items.hr-leave-pending-overdue';
    case 'hr-attendance-exceptions-pending':
      return 'hr.ops.feed.items.hr-attendance-exceptions-pending';
    case 'hr-attendance-pre-payroll-unfrozen':
      return 'hr.ops.feed.items.hr-attendance-pre-payroll-unfrozen';
    case 'hr-recruiting-sla-bottleneck':
      return 'hr.ops.feed.items.hr-recruiting-sla-bottleneck';
    case 'hr-recruiting-offer-ready-to-hire':
      return 'hr.ops.feed.items.hr-recruiting-offer-ready-to-hire';
  }
}

export function actionFeedBriefMessageKey(key: HrActionFeedBriefKey): MessageKey {
  switch (key) {
    case 'probationOverdue':
      return 'hr.ops.feed.brief.probationOverdue';
    case 'probationUpcoming':
      return 'hr.ops.feed.brief.probationUpcoming';
    case 'contractRenewalOverdue':
      return 'hr.ops.feed.brief.contractRenewalOverdue';
    case 'contractRenewalUpcoming':
      return 'hr.ops.feed.brief.contractRenewalUpcoming';
    case 'certificatesOverdue':
      return 'hr.ops.feed.brief.certificatesOverdue';
    case 'certificatesUpcoming':
      return 'hr.ops.feed.brief.certificatesUpcoming';
    case 'workPermitsOverdue':
      return 'hr.ops.feed.brief.workPermitsOverdue';
    case 'workPermitsUpcoming':
      return 'hr.ops.feed.brief.workPermitsUpcoming';
    case 'leaveCarryoverOverdue':
      return 'hr.ops.feed.brief.leaveCarryoverOverdue';
    case 'leaveCarryoverUpcoming':
      return 'hr.ops.feed.brief.leaveCarryoverUpcoming';
    case 'pendingApprovals':
      return 'hr.ops.feed.brief.pendingApprovals';
    case 'pendingApprovalsL1':
      return 'hr.ops.feed.brief.pendingApprovalsL1';
    case 'draftPayrollRuns':
      return 'hr.ops.feed.brief.draftPayrollRuns';
    case 'openAppraisalCycles':
      return 'hr.ops.feed.brief.openAppraisalCycles';
    case 'missingOnboardingDocs':
      return 'hr.ops.feed.brief.missingOnboardingDocs';
    case 'unreturnedOffboardingAssets':
      return 'hr.ops.feed.brief.unreturnedOffboardingAssets';
    case 'pendingPitForms':
      return 'hr.ops.feed.brief.pendingPitForms';
    case 'pli01Window':
      return 'hr.ops.feed.brief.pli01Window';
    case 'shiftUnderstaffed':
      return 'hr.ops.feed.brief.shiftUnderstaffed';
    case 'overtimeCapRisk':
      return 'hr.ops.feed.brief.overtimeCapRisk';
    case 'kioskOfflinePending':
      return 'hr.ops.feed.brief.kioskOfflinePending';
    case 'kioskAnomalyReview':
      return 'hr.ops.feed.brief.kioskAnomalyReview';
    case 'chuyenCanNearMiss':
      return 'hr.ops.feed.brief.chuyenCanNearMiss';
    case 'branchCostSpike':
      return 'hr.ops.feed.brief.branchCostSpike';
    case 'staffExpensePending':
      return 'hr.ops.feed.brief.staffExpensePending';
    case 'pettyCashCapWarning':
      return 'hr.ops.feed.brief.pettyCashCapWarning';
    case 'commissionPendingApproval':
      return 'hr.ops.feed.brief.commissionPendingApproval';
    case 'commissionClawbackReview':
      return 'hr.ops.feed.brief.commissionClawbackReview';
    case 'payrollBudgetOverrun':
      return 'hr.ops.feed.brief.payrollBudgetOverrun';
    case 'hiringBudgetAlert':
      return 'hr.ops.feed.brief.hiringBudgetAlert';
    case 'globalPayrollDraftOpen':
      return 'hr.ops.feed.brief.globalPayrollDraftOpen';
    case 'globalPayrollMissingPayoutDetails':
      return 'hr.ops.feed.brief.globalPayrollMissingPayoutDetails';
    case 'hrOnboardingMissingPayrollFields':
      return 'hr.ops.feed.brief.hrOnboardingMissingPayrollFields';
    case 'hrSelfOnboardingPendingReview':
      return 'hr.ops.feed.brief.hrSelfOnboardingPendingReview';
  }
}

export function formatActionFeedBriefBullet(
  bullet: HrActionFeedBriefBullet,
  locale: Locale,
  translate: Translate,
): string {
  const rawCount = bullet.params.count;
  const count = rawCount === undefined ? '0' : String(rawCount);
  const rawDate = typeof bullet.params.date === 'string' ? bullet.params.date.trim() : '';
  const date = rawDate ? formatDateShort(rawDate, locale) : '';
  const period = typeof bullet.params.period === 'string' ? bullet.params.period : '';
  if (bullet.key === 'openAppraisalCycles' && !date) {
    return translate('hr.ops.feed.brief.openAppraisalCyclesNoDate', { count });
  }
  return translate(actionFeedBriefMessageKey(bullet.key), { count, date, period });
}

export function formatActionFeedDaysHint(
  daysRemaining: number | null,
  translate: Translate,
): string | null {
  if (daysRemaining === null || !Number.isFinite(daysRemaining)) return null;
  const whole = Math.trunc(daysRemaining);
  if (whole < 0) {
    return translate('hr.ops.feed.overdueDays', { days: String(Math.abs(whole)) });
  }
  if (whole === 0) {
    return translate('hr.ops.feed.dueToday');
  }
  return translate('hr.ops.feed.daysRemaining', { days: String(whole) });
}

export type ActionFeedNavigationTarget =
  | { kind: 'in-app'; targetTab: 'team'; buttonLabelKey: MessageKey }
  | {
      kind: 'in-app-section';
      section: 'kiosk-offline';
      filterHighSkew?: boolean;
      buttonLabelKey: MessageKey;
    }
  | {
      kind: 'in-app-section';
      section: 'self-onboarding';
      onboardingFilter: 'payroll_blocking' | 'pending_review';
      buttonLabelKey: MessageKey;
    }
  | {
      kind: 'in-app-section';
      section: 'payroll-close';
      guidedStep: 1 | 2 | 3;
      runId: string | null;
      buttonLabelKey: MessageKey;
    }
  | {
      kind: 'in-app-section';
      section: 'job-pay-change';
      changeFilter: 'pending_approval' | 'scheduled';
      buttonLabelKey: MessageKey;
    }
  | {
      kind: 'in-app-section';
      section: 'attendance-workbench';
      focus: 'exceptions' | 'freeze';
      month: string | null;
      buttonLabelKey: MessageKey;
    }
  | {
      kind: 'in-app-section';
      section: 'recruiting';
      recruitingFocus: HrRecruitingWatchFocus;
      buttonLabelKey: MessageKey;
    }
  | { kind: 'web-only'; guidanceKey: MessageKey };

const GUIDED_PAYROLL_UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function extractAttendanceWorkbenchMonthFromHref(
  href: string | null | undefined,
): string | null {
  if (typeof href !== 'string') return null;
  const trimmed = href.trim();
  if (!trimmed.startsWith('/') || trimmed.startsWith('//')) return null;
  const withoutHash = trimmed.split('#')[0] ?? '';
  const queryStart = withoutHash.indexOf('?');
  if (queryStart === -1) return null;
  const path = withoutHash.slice(0, queryStart);
  if (path !== '/hr/attendance' && !path.startsWith('/hr/attendance/')) return null;
  const query = withoutHash.slice(queryStart + 1);
  for (const part of query.split('&')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    const key = part.slice(0, eq);
    if (key !== 'month') continue;
    try {
      const val = decodeURIComponent(part.slice(eq + 1)).trim();
      return MONTH_RE.test(val) ? val : null;
    } catch {
      return null;
    }
  }
  return null;
}

export function extractGuidedPayrollRunIdFromHref(href: string | null | undefined): string | null {
  if (typeof href !== 'string') return null;
  const trimmed = href.trim();
  if (!trimmed.startsWith('/') || trimmed.startsWith('//')) return null;
  const withoutHash = trimmed.split('#')[0] ?? '';
  const queryStart = withoutHash.indexOf('?');
  if (queryStart === -1) return null;
  const path = withoutHash.slice(0, queryStart);
  if (path !== '/hr/payroll' && !path.startsWith('/hr/payroll/')) return null;
  const query = withoutHash.slice(queryStart + 1);
  for (const part of query.split('&')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    const key = part.slice(0, eq);
    if (key !== 'runId') continue;
    try {
      const val = decodeURIComponent(part.slice(eq + 1)).trim();
      return GUIDED_PAYROLL_UUID_RE.test(val) ? val : null;
    } catch {
      return null;
    }
  }
  return null;
}

function webGuidanceKeyForHref(href: string): MessageKey {
  if (href.startsWith('/hr/employees')) return 'hr.ops.feed.guidance.employees';
  if (href.startsWith('/hr/attendance')) return 'hr.ops.feed.guidance.attendance';
  if (href.startsWith('/hr/payroll')) return 'hr.ops.feed.guidance.payroll';
  if (href.startsWith('/hr/declarations')) return 'hr.ops.feed.guidance.declarations';
  return 'hr.ops.feed.guidance.general';
}

/**
 * Resolves safe navigation for Action Feed items: pending approvals route in-app to the 'team' tab
 * when available; kiosk offline & anomaly items open the in-screen offline punch review section;
 * Stage 41 self-onboarding watches focus Self-Onboarding; Stage 42 guided payroll watches jump
 * directly to Payroll Close Step 2 or Step 3 without altering HR_OPS_PILLS;
 * web-only items always display read-only guidance without external URL launches.
 */
export function resolveActionFeedNavigation(
  item: {
    id: HrActionFeedDisplayItemId;
    category?: HrActionFeedItem['category'];
    href: string;
  },
  options: { canOpenTeam: boolean },
): ActionFeedNavigationTarget {
  if (item.id === 'hr-job-pay-change-pending-approval') {
    return {
      kind: 'in-app-section',
      section: 'job-pay-change',
      changeFilter: 'pending_approval',
      buttonLabelKey: 'hr.ops.feed.actions.openJobPayChangePending',
    };
  }
  if (item.id === 'hr-job-pay-change-scheduled-due') {
    return {
      kind: 'in-app-section',
      section: 'job-pay-change',
      changeFilter: 'scheduled',
      buttonLabelKey: 'hr.ops.feed.actions.openJobPayChangeScheduled',
    };
  }
  if (item.id === 'hr-attendance-exceptions-pending') {
    return {
      kind: 'in-app-section',
      section: 'attendance-workbench',
      focus: 'exceptions',
      month: extractAttendanceWorkbenchMonthFromHref(item.href),
      buttonLabelKey: 'hr.ops.feed.actions.openAttendanceExceptions',
    };
  }
  if (item.id === 'hr-attendance-pre-payroll-unfrozen') {
    return {
      kind: 'in-app-section',
      section: 'attendance-workbench',
      focus: 'freeze',
      month: extractAttendanceWorkbenchMonthFromHref(item.href),
      buttonLabelKey: 'hr.ops.feed.actions.openAttendanceFreeze',
    };
  }
  if (item.id === 'hr-recruiting-sla-bottleneck') {
    return {
      kind: 'in-app-section',
      section: 'recruiting',
      recruitingFocus: 'bottleneck',
      buttonLabelKey: 'hr.ops.feed.actions.openRecruitingBottleneck',
    };
  }
  if (item.id === 'hr-recruiting-offer-ready-to-hire') {
    return {
      kind: 'in-app-section',
      section: 'recruiting',
      recruitingFocus: 'offer_ready',
      buttonLabelKey: 'hr.ops.feed.actions.openRecruitingOfferReady',
    };
  }
  if (item.id === 'hr-leave-overlap-risk' || item.id === 'hr-leave-pending-overdue') {
    if (options.canOpenTeam) {
      return {
        kind: 'in-app',
        targetTab: 'team',
        buttonLabelKey: 'hr.ops.feed.actions.openTeamLeaveCalendar',
      };
    }
    return {
      kind: 'web-only',
      guidanceKey: 'hr.ops.feed.guidance.attendance',
    };
  }
  if (item.id === 'hr-guided-payroll-ready-to-review') {
    return {
      kind: 'in-app-section',
      section: 'payroll-close',
      guidedStep: 2,
      runId: extractGuidedPayrollRunIdFromHref(item.href),
      buttonLabelKey: 'hr.ops.feed.actions.openGuidedPayrollReview',
    };
  }
  if (item.id === 'hr-guided-payroll-payslips-unpublished') {
    return {
      kind: 'in-app-section',
      section: 'payroll-close',
      guidedStep: 3,
      runId: extractGuidedPayrollRunIdFromHref(item.href),
      buttonLabelKey: 'hr.ops.feed.actions.openGuidedPayrollPublish',
    };
  }
  if (
    item.id === 'hr-onboarding-missing-payroll-fields' ||
    item.category === 'onboarding_missing_payroll_fields'
  ) {
    return {
      kind: 'in-app-section',
      section: 'self-onboarding',
      onboardingFilter: 'payroll_blocking',
      buttonLabelKey: 'hr.ops.feed.actions.openOnboardingMissingPayroll',
    };
  }
  if (
    item.id === 'hr-self-onboarding-pending-review' ||
    item.category === 'self_onboarding_pending_review'
  ) {
    return {
      kind: 'in-app-section',
      section: 'self-onboarding',
      onboardingFilter: 'pending_review',
      buttonLabelKey: 'hr.ops.feed.actions.openSelfOnboardingReview',
    };
  }
  if (item.id === 'kiosk-offline-pending' || item.category === 'kiosk_offline_pending') {
    return {
      kind: 'in-app-section',
      section: 'kiosk-offline',
      buttonLabelKey: 'hr.kiosk.ops.openOfflineQueue',
    };
  }
  if (item.id === 'kiosk-anomaly-review' || item.category === 'kiosk_anomaly_review') {
    return {
      kind: 'in-app-section',
      section: 'kiosk-offline',
      filterHighSkew: true,
      buttonLabelKey: 'hr.kiosk.ops.reviewAnomalies',
    };
  }
  const isPendingApproval =
    item.id === 'pending-approvals' ||
    item.id === 'pending-approvals-l1' ||
    item.category === 'pending_approvals';
  if (isPendingApproval && options.canOpenTeam) {
    return {
      kind: 'in-app',
      targetTab: 'team',
      buttonLabelKey: 'hr.ops.feed.actions.openTeam',
    };
  }
  if (item.id === 'hiring-budget-alert' && item.href.startsWith('/hr/my') && options.canOpenTeam) {
    return {
      kind: 'in-app',
      targetTab: 'team',
      buttonLabelKey: 'hr.ops.feed.actions.openTeam',
    };
  }
  return {
    kind: 'web-only',
    guidanceKey: webGuidanceKeyForHref(item.href),
  };
}

export function formatExecutiveVnd(
  raw: string | null | undefined,
  locale: Locale = 'vi',
  currency = 'VND',
): string {
  const code = normalizeHrCurrency(currency);
  if (code === 'VND') {
    const formatted = formatMoney(raw, 'VND', locale);
    return formatted || formatMoney('0', 'VND', locale);
  }
  return formatHrMoneyOrZero(raw, code, locale);
}

export function formatExecutiveDecimal(raw: string | null | undefined, locale: Locale = 'vi'): string {
  const formatted = formatDecimalString(raw, locale);
  return formatted || '0';
}

export function formatExecutivePct(raw: string | null | undefined, locale: Locale = 'vi'): string {
  return `${formatExecutiveDecimal(raw, locale)}%`;
}

export function executiveRunStatusMessageKey(status: HrExecutiveRunStatus | null): MessageKey {
  switch (status) {
    case 'draft':
      return 'hr.ops.exec.runStatus.draft';
    case 'approved':
      return 'hr.ops.exec.runStatus.approved';
    case 'paid':
      return 'hr.ops.exec.runStatus.paid';
    case 'closed':
      return 'hr.ops.exec.runStatus.closed';
    default:
      return 'hr.ops.exec.runStatus.none';
  }
}

export function executiveRunStatusTone(
  status: HrExecutiveRunStatus | null,
): 'info' | 'warn' | 'success' {
  if (status === 'draft') return 'warn';
  if (status === 'paid' || status === 'closed') return 'success';
  return 'info';
}

export function executiveDigestAiReasonTone(reason: HrExecutiveDigestAiReason): 'info' | 'warn' {
  if (reason === 'ok' || reason === 'off') return 'info';
  return 'warn';
}

export function executiveDigestAiReasonMessageKey(reason: HrExecutiveDigestAiReason): MessageKey {
  switch (reason) {
    case 'ok':
      return 'hr.ops.digest.aiStates.ok';
    case 'off':
      return 'hr.ops.digest.aiStates.off';
    case 'budget':
      return 'hr.ops.digest.aiStates.budget';
    case 'rate_limited':
      return 'hr.ops.digest.aiStates.rate_limited';
    case 'refused':
      return 'hr.ops.digest.aiStates.refused';
    case 'unavailable':
      return 'hr.ops.digest.aiStates.unavailable';
  }
}

/**
 * 100% deterministic executive summary built solely from formatted decimal strings and counts
 * when AI is off, over budget, rate-limited, refused, or temporarily unavailable.
 */
export function buildDeterministicExecutiveDigest(
  dashboard: HrExecutiveDashboardResult,
  locale: Locale,
  reason: Exclude<HrExecutiveDigestAiReason, 'ok'> = 'off',
  orgBaseCurrency?: string | null,
): HrExecutiveDigestResult {
  const vi = locale === 'vi';
  const currency = resolveHrCurrency(orgBaseCurrency);
  const k = dashboard.kpis;
  const employerCost = formatExecutiveVnd(k.payrollEmployerCostTotal, locale, currency);
  const gross = formatExecutiveVnd(k.payrollGrossTotal, locale, currency);
  const net = formatExecutiveVnd(k.payrollNetTotal, locale, currency);
  const leaveAmount = formatExecutiveVnd(k.leaveLiabilityAmount, locale, currency);
  const leaveDays = formatExecutiveDecimal(k.remainingLeaveDaysTotal, locale);
  const turnover = formatExecutivePct(k.turnoverRatePct, locale);

  const summary = vi
    ? `Kỳ ${dashboard.asOfMonth} (${dashboard.windowMonths} tháng): ${k.activeHeadcount} nhân sự đang làm việc (+${k.newHiresCount} mới, -${k.leaversCount} nghỉ, tỷ lệ nghỉ ${turnover}). Tổng chi phí doanh nghiệp kỳ lương gần nhất đạt ${employerCost}.`
    : `Period ${dashboard.asOfMonth} (${dashboard.windowMonths} months): ${k.activeHeadcount} active staff (+${k.newHiresCount} hires, -${k.leaversCount} leavers, ${turnover} turnover). Latest employer payroll cost is ${employerCost}.`;

  const highlights: string[] = [];

  if (k.latestPayrollMonth) {
    highlights.push(
      vi
        ? `Quỹ lương kỳ ${k.latestPayrollMonth}: Tổng thu nhập ${gross}, thực lĩnh ${net}, chi phí doanh nghiệp ${employerCost}.`
        : `Payroll ${k.latestPayrollMonth}: Gross ${gross}, net ${net}, employer cost ${employerCost}.`,
    );
  } else {
    highlights.push(
      vi
        ? 'Chưa có kỳ lương nào được tạo trong khung thời gian này.'
        : 'No payroll runs have been recorded in this window yet.',
    );
  }

  highlights.push(
    vi
      ? `Nghĩa vụ phép năm còn lại: ${leaveDays} ngày (${k.leaveLiabilityEmployees} nhân sự), giá trị ước tính ${leaveAmount}.`
      : `Remaining leave liability: ${leaveDays} day(s) across ${k.leaveLiabilityEmployees} employee(s), estimated at ${leaveAmount}.`,
  );

  if (dashboard.departments.length > 0) {
    const first = dashboard.departments[0]!;
    const deptLabel =
      first.departmentId === null
        ? vi
          ? 'Chưa phân phòng ban'
          : 'Unassigned department'
        : first.departmentName;
    const deptCost = formatExecutiveVnd(first.windowEmployerCost, locale, currency);
    highlights.push(
      vi
        ? `Đơn vị đang theo dõi ${dashboard.departments.length} phòng ban; phòng ban đầu bảng (${deptLabel}, ${first.activeHeadcount} nhân sự) có tổng chi phí DN ${dashboard.windowMonths} tháng là ${deptCost}.`
        : `Tracking ${dashboard.departments.length} department(s); top listed department (${deptLabel}, ${first.activeHeadcount} staff) totals ${deptCost} in ${dashboard.windowMonths}-month employer cost.`,
    );
  }

  return {
    legalEntityId: dashboard.legalEntityId,
    asOfMonth: dashboard.asOfMonth,
    windowMonths: dashboard.windowMonths,
    summary,
    highlights,
    ai: {
      ok: false,
      reason,
    },
  };
}
