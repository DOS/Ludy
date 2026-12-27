// SPDX-License-Identifier: AGPL-3.0-only
// Ly's deterministic HR watches in Vy's workspace rail (#9729). `hr.today.actionFeed` answers with zero model calls and is
// scoped by the server (owner, admin, or an L1 department manager; empty for everyone else), so the rail works the same with
// AI off. Each watch becomes a rail task attributed to Ly, the hired HR operations coworker, that opens the matching HR screen.
import type { HrActionFeedItem, HrActionFeedItemId } from '@ludy/kernel-contract';
import type { TaskItem, TaskStatus } from '../components/vy/vy-tasks-rail.tsx';

// The prefix of a watch's rail id, so it never collides with a task id and the workspace knows to open an HR screen.
export const HR_WATCH_ID_PREFIX = 'hr-watch:';

const READY_FOR_REVIEW = new Set<HrActionFeedItem['category']>([
  'draft_payroll_runs',
  'global_payroll_draft_open',
  'open_appraisal_cycles',
  'pli_01_window',
  'kiosk_anomaly_review',
  'chuyen_can_near_miss',
  'branch_cost_spike',
  'self_onboarding_pending_review',
]);
const DEADLINE_NEEDS_INPUT = new Set<HrActionFeedItem['category']>([
  'contract_renewal',
  'probation',
  'work_permits',
  'certificates',
  'shift_understaffed',
  'overtime_cap_risk',
]);

// Drafts and open cycles wait for a person's review; approvals, and contract, probation or permit deadlines that are overdue or
// within a week, need someone's input; every other upcoming watch is tracked.
export function hrWatchStatus(
  item: Pick<HrActionFeedItem, 'category' | 'bucket'> & { severity?: HrActionFeedItem['severity'] | undefined },
): TaskStatus {
  if (READY_FOR_REVIEW.has(item.category)) return 'readyForReview';
  if (
    item.category === 'petty_cash_cap_warning' ||
    item.category === 'payroll_budget_overrun' ||
    item.category === 'hiring_budget_alert'
  ) {
    return item.severity === 'critical' ? 'needsInput' : 'tracking';
  }
  if (
    item.category === 'pending_approvals' ||
    item.category === 'kiosk_offline_pending' ||
    item.category === 'staff_expense_pending' ||
    item.category === 'commission_pending_approval' ||
    item.category === 'commission_clawback_review' ||
    item.category === 'global_payroll_missing_payout_details' ||
    item.category === 'onboarding_missing_payroll_fields'
  ) {
    return 'needsInput';
  }
  if (DEADLINE_NEEDS_INPUT.has(item.category) && (item.bucket === 'overdue' || item.bucket === 'within_7d')) {
    return 'needsInput';
  }
  return 'tracking';
}

// The two watches on job and pay changes (#12519) reach the rail as Today items, not through the action feed. Each opens the
// one place that settles it, whatever path the item carries.
export const HR_TODAY_WATCH_HREFS: Readonly<Record<string, string>> = {
  'hr-job-pay-change-pending-approval': '/hr/employees?tab=approvals&section=job_pay_changes',
  'hr-job-pay-change-scheduled-due': '/hr/employees?tab=directory&filter=scheduled_changes',
};

// Stage 45 S45-3 (#12891): The two content-free attendance & pre-payroll freeze watches (#12890) reach Vy as Today items.
// Canonical hrefs preserve a valid server-supplied `&month=YYYY-MM` rollover parameter when present.
export const HR_ATTENDANCE_WORKBENCH_WATCH_HREFS: Readonly<Record<string, string>> = {
  'hr-attendance-exceptions-pending': '/hr/attendance?view=exceptions',
  'hr-attendance-pre-payroll-unfrozen': '/hr/attendance?view=exceptions&focus=freeze',
};

const WATCH_MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

export function hrAttendanceWorkbenchWatchHref(id: string, rawHref?: string | null): string | null {
  if (!Object.hasOwn(HR_ATTENDANCE_WORKBENCH_WATCH_HREFS, id)) return null;
  const canonical = HR_ATTENDANCE_WORKBENCH_WATCH_HREFS[id] ?? null;
  if (canonical === null) return null;
  if (rawHref) {
    const safeRaw = safeHrHref(rawHref);
    if (safeRaw !== null) {
      const qIdx = safeRaw.indexOf('?');
      if (qIdx >= 0) {
        const query = safeRaw.slice(qIdx + 1).split('#', 1)[0] ?? '';
        const month = new URLSearchParams(query).get('month')?.trim() ?? '';
        if (WATCH_MONTH_RE.test(month)) {
          return safeHrHref(`${canonical}&month=${month}`);
        }
      }
    }
  }
  return safeHrHref(canonical);
}

// Stage 46 S46-3 (#13065): The two content-free recruiting pipeline watches (#13064) reach Vy as Today items.
export const HR_RECRUITING_PIPELINE_WATCH_HREFS: Readonly<Record<string, string>> = {
  'hr-recruiting-sla-bottleneck': '/hr/recruiting?view=board&focus=bottleneck',
  'hr-recruiting-offer-ready-to-hire': '/hr/recruiting?view=board&stage=offer',
};

// Stage 47 S47-3 (#13212): Expiring/expired certificate Today watches jump directly to Records -> Certificates.
export const HR_CERTIFICATE_WATCH_HREFS: Readonly<Record<string, string>> = {
  'certificates-expiring': '/hr/employees?tab=records&section=certificates',
  'certificates-expired': '/hr/employees?tab=records&section=certificates',
};

// Stage 47 S47-4 (#13213): Performance-linked compensation watches (#13211) jump directly to Stage 43 queues.
export const HR_PERF_COMP_WATCH_HREFS: Readonly<Record<string, string>> = {
  'hr-perf-comp-pending-proposal': '/hr/employees?tab=approvals&section=job_pay_changes',
  'hr-perf-comp-unsigned-addendum': '/hr/employees?tab=directory&filter=scheduled_changes',
};

export function hrPerfCompWatchHref(id: string): string | null {
  if (!Object.hasOwn(HR_PERF_COMP_WATCH_HREFS, id)) return null;
  const canonical = HR_PERF_COMP_WATCH_HREFS[id] ?? null;
  return canonical === null ? null : safeHrHref(canonical);
}

export function hrRecruitingPipelineWatchHref(id: string): string | null {
  if (!Object.hasOwn(HR_RECRUITING_PIPELINE_WATCH_HREFS, id)) return null;
  const canonical = HR_RECRUITING_PIPELINE_WATCH_HREFS[id] ?? null;
  return canonical === null ? null : safeHrHref(canonical);
}

export function hrTodayWatchHref(id: string, rawHref?: string | null): string | null {
  if (Object.hasOwn(HR_TODAY_WATCH_HREFS, id)) {
    return HR_TODAY_WATCH_HREFS[id] ?? null;
  }
  if (Object.hasOwn(HR_CERTIFICATE_WATCH_HREFS, id)) {
    return safeHrHref(HR_CERTIFICATE_WATCH_HREFS[id] ?? '');
  }
  const perfCompHref = hrPerfCompWatchHref(id);
  if (perfCompHref !== null) return perfCompHref;
  const attendanceHref = hrAttendanceWorkbenchWatchHref(id, rawHref);
  if (attendanceHref !== null) return attendanceHref;
  return hrRecruitingPipelineWatchHref(id);
}

// An in-app HR path only: `/hr` or below it, no scheme, host, protocol-relative start, backslash, dot segment, whitespace or
// control character, so a watch can never send the user off Ludy or into another org.
export function safeHrHref(href: string): string | null {
  if (href.length > 2000) return null;
  if (!/^\/hr(?:[/?#]|$)/.test(href)) return null;
  if (/[\\\s\p{C}]/u.test(href)) return null;
  const path = href.split(/[?#]/, 1)[0] ?? '';
  if (path.includes('//')) return null;
  if (path.split('/').some((seg) => seg === '.' || seg === '..' || /^%2e/i.test(seg) || /%2f|%5c/i.test(seg))) return null;
  return href;
}

export interface HrWatchLabels {
  ownerName: string;
  title: (id: HrActionFeedItemId) => string;
  count: (count: number) => string;
  due: (dueDate: string) => string;
  noDue: string;
  sourceType: string;
  openStep: string;
}

export function hrWatchHref(
  item: Pick<HrActionFeedItem, 'href' | 'tabHint'> & {
    category?: HrActionFeedItem['category'] | undefined;
  },
): string | null {
  const base = safeHrHref(item.href);
  if (base === null) return null;
  if (
    (base === '/hr/payroll' && item.tabHint === 'global_close') ||
    item.category === 'global_payroll_draft_open' ||
    item.category === 'global_payroll_missing_payout_details'
  ) {
    return safeHrHref('/hr/payroll?tab=global_close');
  }
  if (base === '/hr/attendance' && item.tabHint === 'shifts') {
    return safeHrHref('/hr/attendance?tab=shifts');
  }
  if (base === '/hr/attendance' && (item.tabHint === 'kiosk_offline' || item.tabHint === 'kiosk_anomalies')) {
    return safeHrHref('/hr/attendance?tab=kiosk');
  }
  if (base === '/hr/payroll' && item.tabHint === 'attendance_pay') {
    return safeHrHref('/hr/payroll?tab=attendance_pay');
  }
  if (base === '/hr/payroll' && item.tabHint === 'branch_cost') {
    return safeHrHref('/hr/payroll?tab=branch_cost');
  }
  if (base === '/hr/employees' && item.tabHint === 'certificates') {
    return safeHrHref('/hr/employees?tab=records&section=certificates');
  }
  if (base === '/hr/employees' && item.tabHint === 'staff_expenses') {
    return safeHrHref('/hr/employees?tab=approvals&section=staff_expenses');
  }
  if (base === '/hr/my' && item.tabHint === 'staff_expenses') {
    return safeHrHref('/hr/my?tab=staff_expenses');
  }
  if (base === '/hr/employees' && item.tabHint === 'commissions') {
    return safeHrHref('/hr/employees?tab=approvals&section=commissions');
  }
  if (base === '/hr/my' && item.tabHint === 'commissions') {
    return safeHrHref('/hr/my?tab=commissions');
  }
  if (base === '/hr/payroll' && item.tabHint === 'budget') {
    return safeHrHref('/hr/payroll?tab=budget');
  }
  if (base === '/hr/recruiting' && (item.tabHint === 'headcount_slots' || item.tabHint === 'budget')) {
    return safeHrHref('/hr/recruiting?tab=headcount_slots');
  }
  if (base === '/hr/my' && item.tabHint === 'headcount_slots') {
    return safeHrHref('/hr/my?tab=headcount_slots');
  }
  if (base === '/hr/employees' && item.category === 'onboarding_missing_payroll_fields') {
    return safeHrHref('/hr/employees?missing=payroll_blocking');
  }
  if (base === '/hr/employees' && item.category === 'self_onboarding_pending_review') {
    return safeHrHref('/hr/employees?onboarding=submitted');
  }
  return base;
}

export function hrWatchesToTasks(items: readonly HrActionFeedItem[], labels: HrWatchLabels): TaskItem[] {
  const tasks: TaskItem[] = [];
  for (const item of items) {
    const href = hrWatchHref(item);
    if (href === null) continue;
    tasks.push({
      id: `${HR_WATCH_ID_PREFIX}${item.id}`,
      title: labels.title(item.id),
      status: hrWatchStatus(item),
      timestamp: item.dueDate ? labels.due(item.dueDate) : labels.noDue,
      sourceRecords: [{ id: item.id, name: labels.count(item.count), type: labels.sourceType }],
      planSteps: [labels.openStep],
      href,
      owner: labels.ownerName,
    });
  }
  return tasks;
}
