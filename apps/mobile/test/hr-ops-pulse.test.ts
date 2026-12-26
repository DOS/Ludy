// SPDX-License-Identifier: AGPL-3.0-only
// Unit, RBAC gating, Action Feed routing, decimal-safe KPI formatting, deterministic AI-off
// Ly executive digest fallback, copy hygiene, and @ludy/kernel-contract sync tests for S36-1 (#9663).

import type { LudyClient } from '@ludy/client';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { createTranslator } from '../src/i18n.ts';
import { HR_OPS_PULSE_MESSAGES } from '../src/screens/hr/i18n-ops-pulse.ts';
import {
  loadHrOpsActionFeed,
  loadHrOpsExecutiveDashboard,
  requestHrOpsExecutiveDigest,
} from '../src/screens/hr/ops-pulse-actions.ts';
import {
  actionFeedBucketBadgeMessageKey,
  actionFeedBucketFilterMessageKey,
  actionFeedItemTitleKey,
  actionFeedSeverityMessageKey,
  actionFeedSeverityTone,
  buildDeterministicExecutiveDigest,
  buildHrActionFeedInput,
  buildHrExecutiveDashboardInput,
  buildHrExecutiveDigestInput,
  canOpenHrOpsSubTab,
  clampActionFeedWindowDays,
  classifyOpsPulseError,
  countForActionFeedBucket,
  executiveDigestAiReasonMessageKey,
  executiveDigestAiReasonTone,
  executiveRunStatusMessageKey,
  executiveRunStatusTone,
  filterActionFeedItems,
  formatActionFeedBriefBullet,
  formatActionFeedDaysHint,
  formatExecutiveDecimal,
  formatExecutivePct,
  formatExecutiveVnd,
  HR_ACTION_FEED_FILTER_BUCKETS,
  HR_ACTION_FEED_WINDOW_DEFAULT,
  HR_ACTION_FEED_WINDOW_MAX,
  HR_ACTION_FEED_WINDOW_MIN,
  HR_EXECUTIVE_WINDOW_MONTHS,
  HR_OPS_PILLS,
  hrOpsActionFeedQueryKey,
  hrOpsActionFeedScopeKey,
  hrOpsExecutiveQueryKey,
  hrOpsExecutiveScopeKey,
  matchesActionFeedBucket,
  opsPulseFailureMessageKey,
  resolveActionFeedNavigation,
  type HrActionFeedBriefBullet,
  type HrActionFeedBriefKey,
  type HrActionFeedItem,
  type HrActionFeedItemId,
  type HrActionFeedResult,
  type HrExecutiveDashboardResult,
  type HrExecutiveDigestAiReason,
  type HrExecutiveDigestResult,
} from '../src/screens/hr/ops-pulse-model.ts';

interface SafeParseResult {
  success: boolean;
  error?: unknown;
}

interface ContractSchema {
  safeParse: (value: unknown) => SafeParseResult;
}

interface HrOpsContractExports {
  zHrActionFeedAsk: ContractSchema;
  zHrExecutiveDashboardAsk: ContractSchema;
  zHrExecutiveDigestAsk: ContractSchema;
}

interface PackageManifest {
  exports?: Record<string, string | { default?: string; import?: string }>;
  main?: string;
}

const MOBILE_ROOT = join(import.meta.dirname, '..');
const REPO_ROOT = join(MOBILE_ROOT, '..', '..');

const LE_ID = '00000000-0000-4000-8000-000000009661';
const DEPT_ENG = '00000000-0000-4000-8000-000000009662';
const DEPT_SALES = '00000000-0000-4000-8000-000000009663';

function resolvePackageEntry(packageRelDir: string): string {
  const packageDir = join(REPO_ROOT, packageRelDir);
  const pkg = JSON.parse(readFileSync(join(packageDir, 'package.json'), 'utf8')) as PackageManifest;
  const rootExport = pkg.exports?.['.'];
  const entry =
    typeof rootExport === 'string'
      ? rootExport
      : typeof rootExport === 'object' && rootExport !== null
        ? (rootExport.import ?? rootExport.default)
        : pkg.main;
  if (typeof entry !== 'string' || entry.length === 0) {
    throw new Error(`Missing package root entry in ${packageRelDir}/package.json`);
  }
  return pathToFileURL(join(packageDir, entry)).href;
}

async function loadOpsContract(): Promise<HrOpsContractExports> {
  const url = resolvePackageEntry('packages/kernel-contract');
  return (await import(/* @vite-ignore */ url)) as HrOpsContractExports;
}

function makeFeedItem(overrides: Partial<HrActionFeedItem> = {}): HrActionFeedItem {
  return {
    id: 'probation-overdue',
    category: 'probation',
    bucket: 'overdue',
    count: 2,
    dueDate: '2026-12-10',
    daysRemaining: -7,
    href: '/hr/employees?focus=probation',
    severity: 'critical',
    ...overrides,
  };
}

function makeActionFeedResult(overrides: Partial<HrActionFeedResult> = {}): HrActionFeedResult {
  const items: HrActionFeedItem[] = [
    makeFeedItem({
      id: 'probation-overdue',
      category: 'probation',
      bucket: 'overdue',
      count: 2,
      dueDate: '2026-12-10',
      daysRemaining: -7,
      href: '/hr/employees?focus=probation',
      severity: 'critical',
    }),
    makeFeedItem({
      id: 'contract-renewal-upcoming',
      category: 'contract_renewal',
      bucket: 'within_7d',
      count: 3,
      dueDate: '2026-12-22',
      daysRemaining: 5,
      href: '/hr/employees?focus=expiring',
      severity: 'warn',
    }),
    makeFeedItem({
      id: 'certificates-upcoming',
      category: 'certificates',
      bucket: 'days_8_15',
      count: 1,
      dueDate: '2026-12-28',
      daysRemaining: 11,
      href: '/hr/employees',
      severity: 'info',
    }),
    makeFeedItem({
      id: 'pli-01-window',
      category: 'pli_01_window',
      bucket: 'days_16_30',
      count: 1,
      dueDate: '2027-01-05',
      daysRemaining: 19,
      href: '/hr/declarations',
      severity: 'info',
    }),
    makeFeedItem({
      id: 'pending-approvals',
      category: 'pending_approvals',
      bucket: 'attention',
      count: 4,
      dueDate: null,
      daysRemaining: null,
      href: '/hr/attendance',
      severity: 'warn',
    }),
  ];

  return {
    todayVn: '2026-12-17',
    windowDays: 30,
    callerRole: 'owner',
    isL1Manager: true,
    llmCost: 0,
    items,
    bucketCounts: {
      total: 5,
      overdue: 1,
      within_7d: 1,
      days_8_15: 1,
      days_16_30: 1,
      attention: 1,
    },
    weeklyBrief: [
      {
        key: 'probationOverdue',
        category: 'probation',
        bucket: 'overdue',
        params: { count: 2, date: '2026-12-10' },
      },
      {
        key: 'pendingApprovals',
        category: 'pending_approvals',
        bucket: 'attention',
        params: { count: 4 },
      },
    ],
    ...overrides,
  };
}

function makeExecutiveDashboard(
  overrides: Partial<HrExecutiveDashboardResult> = {},
): HrExecutiveDashboardResult {
  return {
    legalEntityId: LE_ID,
    legalEntityName: 'Cong ty TNHH Minh Phat',
    asOfMonth: '2026-12',
    windowMonths: 6,
    months: ['2026-07', '2026-08', '2026-09', '2026-10', '2026-11', '2026-12'],
    llmCost: 0,
    kpis: {
      activeHeadcount: 42,
      startHeadcount: 40,
      newHiresCount: 3,
      leaversCount: 1,
      turnoverRatePct: '2.5',
      latestPayrollMonth: '2026-12',
      latestPayrollStatus: 'draft',
      payrollGrossTotal: '845000000',
      payrollNetTotal: '712450000',
      payrollEmployerCostTotal: '1024800000',
      remainingLeaveDaysTotal: '138.5',
      leaveLiabilityAmount: '115200000',
      leaveLiabilityEmployees: 36,
    },
    departments: [
      {
        departmentId: DEPT_ENG,
        departmentCode: 'ENG',
        departmentName: 'Ky thuat',
        activeHeadcount: 24,
        latestGross: '540000000',
        latestNet: '452000000',
        latestEmployerCost: '655000000',
        windowGross: '3240000000',
        windowEmployerCost: '3930000000',
        windowOvertimeHours: '124.5',
        windowLeavers: 1,
        windowNewHires: 2,
      },
      {
        departmentId: DEPT_SALES,
        departmentCode: 'SAL',
        departmentName: 'Kinh doanh',
        activeHeadcount: 18,
        latestGross: '305000000',
        latestNet: '260450000',
        latestEmployerCost: '369800000',
        windowGross: '1830000000',
        windowEmployerCost: '2218800000',
        windowOvertimeHours: '32',
        windowLeavers: 0,
        windowNewHires: 1,
      },
    ],
    monthlyTotals: [],
    trends: {
      payrollByDepartment: [],
      overtimeByDepartment: [],
      headcountByDepartment: [],
    },
    ...overrides,
  };
}

describe('RBAC gating and tenant-scoped query keys', () => {
  it('strictly allows owner and admin (linked or unlinked) and denies member and viewer', () => {
    expect(canOpenHrOpsSubTab('owner')).toBe(true);
    expect(canOpenHrOpsSubTab('admin')).toBe(true);
    expect(canOpenHrOpsSubTab('member')).toBe(false);
    expect(canOpenHrOpsSubTab('viewer')).toBe(false);
  });

  it('scopes all HR Ops query keys under hr prefix with serverUrl, orgSlug, and userId', () => {
    const feedScope = hrOpsActionFeedScopeKey('https://ludy.vn', 'acme');
    const feedKey = hrOpsActionFeedQueryKey('https://ludy.vn', 'acme', 'user-1', 30);
    const feedKeyAnon = hrOpsActionFeedQueryKey('https://ludy.vn', 'acme', null, 7, LE_ID);

    expect(feedScope).toEqual(['hr', 'ops-action-feed', 'https://ludy.vn', 'acme']);
    expect(feedKey).toEqual(['hr', 'ops-action-feed', 'https://ludy.vn', 'acme', 'user-1', 30, '']);
    expect(feedKeyAnon).toEqual([
      'hr',
      'ops-action-feed',
      'https://ludy.vn',
      'acme',
      '',
      7,
      LE_ID,
    ]);

    const execScope = hrOpsExecutiveScopeKey('https://ludy.vn', 'acme');
    const execKey = hrOpsExecutiveQueryKey('https://ludy.vn', 'acme', 'user-1', 12);
    const execKeyAnon = hrOpsExecutiveQueryKey('https://ludy.vn', 'acme', null, 6, LE_ID, '2026-12');

    expect(execScope).toEqual(['hr', 'ops-executive', 'https://ludy.vn', 'acme']);
    expect(execKey).toEqual(['hr', 'ops-executive', 'https://ludy.vn', 'acme', 'user-1', 12, '', '']);
    expect(execKeyAnon).toEqual([
      'hr',
      'ops-executive',
      'https://ludy.vn',
      'acme',
      '',
      6,
      LE_ID,
      '2026-12',
    ]);
  });

  it('defines the 3-pill shell order for S36-1..S36-3', () => {
    expect(HR_OPS_PILLS).toEqual(['pulse', 'payroll-close', 'recruiting']);
    expect(HR_EXECUTIVE_WINDOW_MONTHS).toEqual([6, 12]);
  });
});

describe('Action Feed filtering, formatting, and safe in-app routing', () => {
  it('clamps windowDays cleanly to 1..60 with default 30', () => {
    expect(clampActionFeedWindowDays(undefined)).toBe(HR_ACTION_FEED_WINDOW_DEFAULT);
    expect(clampActionFeedWindowDays(null)).toBe(HR_ACTION_FEED_WINDOW_DEFAULT);
    expect(clampActionFeedWindowDays(Number.NaN)).toBe(HR_ACTION_FEED_WINDOW_DEFAULT);
    expect(clampActionFeedWindowDays(0)).toBe(HR_ACTION_FEED_WINDOW_MIN);
    expect(clampActionFeedWindowDays(-10)).toBe(HR_ACTION_FEED_WINDOW_MIN);
    expect(clampActionFeedWindowDays(90)).toBe(HR_ACTION_FEED_WINDOW_MAX);
    expect(clampActionFeedWindowDays(14.9)).toBe(14);
  });

  it('filters action feed items by all 6 bucket chips and maps bucket counts accurately', () => {
    const feed = makeActionFeedResult();
    expect(HR_ACTION_FEED_FILTER_BUCKETS).toEqual([
      'total',
      'overdue',
      'within_7d',
      'days_8_15',
      'days_16_30',
      'attention',
    ]);

    expect(filterActionFeedItems(feed.items, 'total')).toHaveLength(5);
    expect(filterActionFeedItems(feed.items, 'overdue').map((i) => i.id)).toEqual([
      'probation-overdue',
    ]);
    expect(filterActionFeedItems(feed.items, 'within_7d').map((i) => i.id)).toEqual([
      'contract-renewal-upcoming',
    ]);
    expect(filterActionFeedItems(feed.items, 'days_8_15').map((i) => i.id)).toEqual([
      'certificates-upcoming',
    ]);
    expect(filterActionFeedItems(feed.items, 'days_16_30').map((i) => i.id)).toEqual([
      'pli-01-window',
    ]);
    expect(filterActionFeedItems(feed.items, 'attention').map((i) => i.id)).toEqual([
      'pending-approvals',
    ]);

    expect(matchesActionFeedBucket('overdue', 'total')).toBe(true);
    expect(matchesActionFeedBucket('overdue', 'overdue')).toBe(true);
    expect(matchesActionFeedBucket('overdue', 'attention')).toBe(false);

    expect(countForActionFeedBucket(feed.bucketCounts, 'total')).toBe(5);
    expect(countForActionFeedBucket(feed.bucketCounts, 'overdue')).toBe(1);
    expect(countForActionFeedBucket(null, 'total')).toBe(0);
  });

  it('maps severity tones/labels, daysRemaining hints, and all 20 item titles and weekly brief bullets', () => {
    const tVi = createTranslator('vi');
    const tEn = createTranslator('en');

    expect(actionFeedSeverityTone('critical')).toBe('danger');
    expect(actionFeedSeverityTone('warn')).toBe('warn');
    expect(actionFeedSeverityTone('info')).toBe('info');
    expect(tVi(actionFeedSeverityMessageKey('critical'))).toBe('Khẩn cấp');
    expect(tEn(actionFeedSeverityMessageKey('warn'))).toBe('Warning');

    expect(formatActionFeedDaysHint(-3, tVi)).toBe('Quá hạn 3 ngày');
    expect(formatActionFeedDaysHint(0, tVi)).toBe('Đến hạn hôm nay');
    expect(formatActionFeedDaysHint(5, tVi)).toBe('Còn 5 ngày');
    expect(formatActionFeedDaysHint(null, tVi)).toBeNull();
    expect(formatActionFeedDaysHint(-2, tEn)).toBe('Overdue by 2d');
    expect(formatActionFeedDaysHint(0, tEn)).toBe('Due today');
    expect(formatActionFeedDaysHint(9, tEn)).toBe('9d left');

    for (const bucket of HR_ACTION_FEED_FILTER_BUCKETS) {
      expect(tVi(actionFeedBucketFilterMessageKey(bucket), { count: '2' })).toContain('2');
    }
    for (const bucket of ['overdue', 'within_7d', 'days_8_15', 'days_16_30', 'attention'] as const) {
      expect(tEn(actionFeedBucketBadgeMessageKey(bucket)).length).toBeGreaterThan(0);
    }

    const allItemIds: readonly HrActionFeedItemId[] = [
      'probation-overdue',
      'probation-upcoming',
      'contract-renewal-overdue',
      'contract-renewal-upcoming',
      'certificates-overdue',
      'certificates-upcoming',
      'work-permits-overdue',
      'work-permits-upcoming',
      'leave-carryover-overdue',
      'leave-carryover-upcoming',
      'pending-approvals',
      'pending-approvals-l1',
      'draft-payroll-runs',
      'open-appraisal-cycles',
      'missing-onboarding-docs',
      'unreturned-offboarding-assets',
      'pending-pit-forms',
      'pli-01-window',
      'shift-understaffed',
      'overtime-cap-risk',
      'kiosk-offline-pending',
      'kiosk-anomaly-review',
      'chuyen-can-near-miss',
      'branch-cost-spike',
      'staff-expense-pending',
      'petty-cash-cap-warning',
      'commission-pending-approval',
      'commission-clawback-review',
      'payroll-budget-overrun',
      'hiring-budget-alert',
      'global-payroll-draft-open',
      'global-payroll-missing-payout-details',
      'hr-onboarding-missing-payroll-fields',
      'hr-self-onboarding-pending-review',
    ];
    for (const id of allItemIds) {
      expect(tVi(actionFeedItemTitleKey(id)).trim()).not.toBe('');
      expect(tEn(actionFeedItemTitleKey(id)).trim()).not.toBe('');
    }

    const allBriefKeys: readonly HrActionFeedBriefKey[] = [
      'probationOverdue',
      'probationUpcoming',
      'contractRenewalOverdue',
      'contractRenewalUpcoming',
      'certificatesOverdue',
      'certificatesUpcoming',
      'workPermitsOverdue',
      'workPermitsUpcoming',
      'leaveCarryoverOverdue',
      'leaveCarryoverUpcoming',
      'pendingApprovals',
      'pendingApprovalsL1',
      'draftPayrollRuns',
      'openAppraisalCycles',
      'missingOnboardingDocs',
      'unreturnedOffboardingAssets',
      'pendingPitForms',
      'pli01Window',
      'shiftUnderstaffed',
      'overtimeCapRisk',
      'kioskOfflinePending',
      'kioskAnomalyReview',
      'chuyenCanNearMiss',
      'branchCostSpike',
      'staffExpensePending',
      'pettyCashCapWarning',
      'commissionPendingApproval',
      'commissionClawbackReview',
      'payrollBudgetOverrun',
      'hiringBudgetAlert',
      'globalPayrollDraftOpen',
      'globalPayrollMissingPayoutDetails',
      'hrOnboardingMissingPayrollFields',
      'hrSelfOnboardingPendingReview',
    ];
    for (const key of allBriefKeys) {
      const bullet: HrActionFeedBriefBullet = {
        key,
        category: 'probation',
        bucket: 'overdue',
        params: { count: 3, date: '2026-12-20', period: 'H2-2026' },
      };
      const viLine = formatActionFeedBriefBullet(bullet, 'vi', tVi);
      const enLine = formatActionFeedBriefBullet(bullet, 'en', tEn);
      expect(viLine).not.toMatch(/\{\w+\}/);
      expect(enLine).not.toMatch(/\{\w+\}/);
      expect(viLine).not.toMatch(/[\u2014\u2013]/);
      expect(enLine).not.toMatch(/[\u2014\u2013]/);
    }

    const noDateAppraisal: HrActionFeedBriefBullet = {
      key: 'openAppraisalCycles',
      category: 'open_appraisal_cycles',
      bucket: 'attention',
      params: { count: 2 },
    };
    expect(formatActionFeedBriefBullet(noDateAppraisal, 'vi', tVi)).toBe(
      'Có 2 kỳ đánh giá nhân sự đang mở.',
    );
    expect(formatActionFeedBriefBullet(noDateAppraisal, 'en', tEn)).toBe(
      '2 appraisal cycle(s) are open.',
    );
  });

  it('routes pending_approvals safely in-app to team tab when available and keeps web-only items read-only', () => {
    const pendingItem = makeFeedItem({
      id: 'pending-approvals',
      category: 'pending_approvals',
      href: '/hr/attendance',
    });
    const pendingL1Item = makeFeedItem({
      id: 'pending-approvals-l1',
      category: 'pending_approvals',
      href: '/hr/attendance',
    });

    expect(resolveActionFeedNavigation(pendingItem, { canOpenTeam: true })).toEqual({
      kind: 'in-app',
      targetTab: 'team',
      buttonLabelKey: 'hr.ops.feed.actions.openTeam',
    });
    expect(resolveActionFeedNavigation(pendingL1Item, { canOpenTeam: true })).toEqual({
      kind: 'in-app',
      targetTab: 'team',
      buttonLabelKey: 'hr.ops.feed.actions.openTeam',
    });
    expect(resolveActionFeedNavigation(pendingItem, { canOpenTeam: false })).toEqual({
      kind: 'web-only',
      guidanceKey: 'hr.ops.feed.guidance.attendance',
    });

    expect(
      resolveActionFeedNavigation(
        makeFeedItem({ id: 'draft-payroll-runs', category: 'draft_payroll_runs', href: '/hr/payroll' }),
        { canOpenTeam: true },
      ),
    ).toEqual({
      kind: 'web-only',
      guidanceKey: 'hr.ops.feed.guidance.payroll',
    });

    expect(
      resolveActionFeedNavigation(
        makeFeedItem({ id: 'pli-01-window', category: 'pli_01_window', href: '/hr/declarations' }),
        { canOpenTeam: true },
      ),
    ).toEqual({
      kind: 'web-only',
      guidanceKey: 'hr.ops.feed.guidance.declarations',
    });

    expect(
      resolveActionFeedNavigation(
        makeFeedItem({ id: 'probation-overdue', category: 'probation', href: '/hr/employees?focus=probation' }),
        { canOpenTeam: true },
      ),
    ).toEqual({
      kind: 'web-only',
      guidanceKey: 'hr.ops.feed.guidance.employees',
    });
  });
});

describe('Executive HR Pulse decimal formatting and 100% deterministic Ly digest fallback', () => {
  it('formats large decimal VND strings, decimals, and percentages without JS float precision loss', () => {
    expect(formatExecutiveVnd('1024800000', 'vi')).toBe('1.024.800.000 ₫');
    expect(formatExecutiveVnd('1024800000', 'en')).toBe('1,024,800,000 ₫');
    expect(formatExecutiveVnd('9999999999999999.75', 'vi')).toBe('9.999.999.999.999.999,75 ₫');
    expect(formatExecutiveVnd('-1250000', 'vi')).toBe('-1.250.000 ₫');
    expect(formatExecutiveVnd('', 'vi')).toBe('0 ₫');

    expect(formatExecutiveDecimal('138.5', 'vi')).toBe('138,5');
    expect(formatExecutiveDecimal('138.5', 'en')).toBe('138.5');
    expect(formatExecutiveDecimal(null, 'vi')).toBe('0');

    expect(formatExecutivePct('2.5', 'vi')).toBe('2,5%');
    expect(formatExecutivePct('2.5', 'en')).toBe('2.5%');
    expect(formatExecutivePct('0', 'vi')).toBe('0%');
  });

  it('maps payroll run statuses and all 6 Ly digest AI reasons accurately', () => {
    expect(executiveRunStatusTone('draft')).toBe('warn');
    expect(executiveRunStatusTone('approved')).toBe('info');
    expect(executiveRunStatusTone('paid')).toBe('success');
    expect(executiveRunStatusTone('closed')).toBe('success');
    expect(executiveRunStatusTone(null)).toBe('info');

    expect(executiveRunStatusMessageKey('draft')).toBe('hr.ops.exec.runStatus.draft');
    expect(executiveRunStatusMessageKey('closed')).toBe('hr.ops.exec.runStatus.closed');
    expect(executiveRunStatusMessageKey(null)).toBe('hr.ops.exec.runStatus.none');

    const reasons: readonly HrExecutiveDigestAiReason[] = [
      'ok',
      'off',
      'budget',
      'rate_limited',
      'refused',
      'unavailable',
    ];
    for (const reason of reasons) {
      expect(executiveDigestAiReasonMessageKey(reason)).toBe(`hr.ops.digest.aiStates.${reason}`);
    }
    expect(executiveDigestAiReasonTone('ok')).toBe('info');
    expect(executiveDigestAiReasonTone('off')).toBe('info');
    expect(executiveDigestAiReasonTone('budget')).toBe('warn');
    expect(executiveDigestAiReasonTone('rate_limited')).toBe('warn');
    expect(executiveDigestAiReasonTone('refused')).toBe('warn');
    expect(executiveDigestAiReasonTone('unavailable')).toBe('warn');
  });

  it('builds a 100% deterministic executive digest when AI is off or unavailable in vi and en', () => {
    const dashboard = makeExecutiveDashboard();

    const viFallback = buildDeterministicExecutiveDigest(dashboard, 'vi', 'off');
    expect(viFallback.ai).toEqual({ ok: false, reason: 'off' });
    expect(viFallback.legalEntityId).toBe(LE_ID);
    expect(viFallback.asOfMonth).toBe('2026-12');
    expect(viFallback.windowMonths).toBe(6);
    expect(viFallback.summary).toContain('42 nhân sự');
    expect(viFallback.summary).toContain('1.024.800.000 ₫');
    expect(viFallback.summary).toContain('2,5%');
    expect(viFallback.highlights).toHaveLength(3);
    expect(viFallback.highlights[1]).toContain('138,5 ngày');
    expect(viFallback.summary).not.toMatch(/[\u2014\u2013]/);

    const enFallback = buildDeterministicExecutiveDigest(
      makeExecutiveDashboard({
        kpis: {
          ...dashboard.kpis,
          latestPayrollMonth: null,
          latestPayrollStatus: null,
        },
        departments: [
          {
            ...dashboard.departments[0]!,
            departmentId: null,
            departmentName: '',
          },
        ],
      }),
      'en',
      'budget',
    );
    expect(enFallback.ai).toEqual({ ok: false, reason: 'budget' });
    expect(enFallback.summary).toContain('42 active staff');
    expect(enFallback.highlights[0]).toContain('No payroll runs');
    expect(enFallback.highlights[2]).toContain('Unassigned department');
    expect(enFallback.summary).not.toMatch(/[\u2014\u2013]/);
  });
});

describe('Typed @ludy/client RPC actions and error classification', () => {
  it('calls exact camelCase RPC paths, short-circuits offline, and propagates MFA/auth errors', async () => {
    const actionFeed = vi.fn(async () => makeActionFeedResult());
    const dashboard = vi.fn(async () => makeExecutiveDashboard());
    const digest = vi.fn(
      async (): Promise<HrExecutiveDigestResult> => ({
        legalEntityId: LE_ID,
        asOfMonth: '2026-12',
        windowMonths: 6,
        summary: 'Summary from Ly',
        highlights: ['Highlight 1'],
        ai: { ok: true, reason: 'ok' },
      }),
    );

    const client = {
      hr: {
        today: { actionFeed },
        executive: { dashboard, digest },
      },
    } as unknown as LudyClient;

    expect(await loadHrOpsActionFeed({ client, isOffline: true })).toEqual({
      ok: false,
      reason: 'offline',
    });
    expect(await loadHrOpsExecutiveDashboard({ client, isOffline: true })).toEqual({
      ok: false,
      reason: 'offline',
    });
    expect(await requestHrOpsExecutiveDigest({ client, isOffline: true }, { lang: 'vi' })).toEqual({
      ok: false,
      reason: 'offline',
    });
    expect(actionFeed).not.toHaveBeenCalled();
    expect(dashboard).not.toHaveBeenCalled();
    expect(digest).not.toHaveBeenCalled();

    const feedOutcome = await loadHrOpsActionFeed(
      { client },
      { legalEntityId: LE_ID, windowDays: 14 },
    );
    expect(feedOutcome.ok).toBe(true);
    expect(actionFeed).toHaveBeenCalledWith({ legalEntityId: LE_ID, windowDays: 14 });

    const dashOutcome = await loadHrOpsExecutiveDashboard(
      { client },
      { legalEntityId: LE_ID, months: 12, asOfMonth: '2026-12' },
    );
    expect(dashOutcome.ok).toBe(true);
    expect(dashboard).toHaveBeenCalledWith({
      legalEntityId: LE_ID,
      months: 12,
      asOfMonth: '2026-12',
    });

    const digestOutcome = await requestHrOpsExecutiveDigest(
      { client },
      { legalEntityId: LE_ID, months: 6, asOfMonth: '2026-12', lang: 'en' },
    );
    expect(digestOutcome.ok).toBe(true);
    expect(digest).toHaveBeenCalledWith({
      legalEntityId: LE_ID,
      months: 6,
      asOfMonth: '2026-12',
      lang: 'en',
    });

    const onKernelError = vi.fn();
    dashboard.mockRejectedValueOnce({ code: 'STEP_UP_REQUIRED', status: 403 });
    const stepUpRes = await loadHrOpsExecutiveDashboard({ client, onKernelError });
    expect(stepUpRes).toMatchObject({ ok: false, reason: 'kernel-step-up' });
    expect(onKernelError).toHaveBeenCalledTimes(1);

    expect(classifyOpsPulseError({ code: 'FORBIDDEN', status: 403 }).reason).toBe('forbidden');
    expect(classifyOpsPulseError({ code: 'RATE_LIMITED', status: 429 }).reason).toBe('rate-limited');
    expect(classifyOpsPulseError({ code: 'VALIDATION', status: 422 }).reason).toBe('validation');
    expect(classifyOpsPulseError({ code: 'MODULE_DISABLED', status: 404 }).reason).toBe(
      'module-disabled',
    );
    expect(opsPulseFailureMessageKey('forbidden')).toBe('hr.ops.error.forbidden');
    expect(opsPulseFailureMessageKey('rate-limited')).toBe('hr.ops.error.rateLimited');
    expect(opsPulseFailureMessageKey('validation')).toBe('hr.ops.error.validation');
    expect(opsPulseFailureMessageKey('refused')).toBe('hr.ops.error.generic');
  });
});

describe('Wiring, hygiene invariants, and @ludy/kernel-contract Zod sync', () => {
  it('validates built RPC inputs against @ludy/kernel-contract Zod schemas', async () => {
    const contract = await loadOpsContract();

    expect(contract.zHrActionFeedAsk.safeParse(buildHrActionFeedInput()).success).toBe(true);
    expect(
      contract.zHrActionFeedAsk.safeParse(
        buildHrActionFeedInput({ legalEntityId: LE_ID, windowDays: 45 }),
      ).success,
    ).toBe(true);

    expect(contract.zHrExecutiveDashboardAsk.safeParse(buildHrExecutiveDashboardInput()).success).toBe(
      true,
    );
    expect(
      contract.zHrExecutiveDashboardAsk.safeParse(
        buildHrExecutiveDashboardInput({ legalEntityId: LE_ID, months: 12, asOfMonth: '2026-12' }),
      ).success,
    ).toBe(true);

    expect(
      contract.zHrExecutiveDigestAsk.safeParse(buildHrExecutiveDigestInput({ lang: 'vi' })).success,
    ).toBe(true);
    expect(
      contract.zHrExecutiveDigestAsk.safeParse(
        buildHrExecutiveDigestInput({
          legalEntityId: LE_ID,
          months: 12,
          asOfMonth: '2026-12',
          lang: 'en',
        }),
      ).success,
    ).toBe(true);
  });

  it('enforces exact vi/en parity, coworker framing, zero em/en dashes, and mobile hygiene', () => {
    const viKeys = Object.keys(HR_OPS_PULSE_MESSAGES.vi).sort();
    const enKeys = Object.keys(HR_OPS_PULSE_MESSAGES.en).sort();
    expect(enKeys).toEqual(viKeys);

    expect(HR_OPS_PULSE_MESSAGES.vi['hr.tabs.hrOps']).toBe('Quản trị HR');
    expect(HR_OPS_PULSE_MESSAGES.en['hr.tabs.hrOps']).toBe('HR Ops');
    expect(HR_OPS_PULSE_MESSAGES.vi['hr.ops.digest.button']).toBe('Ly tóm tắt điều hành');
    expect(HR_OPS_PULSE_MESSAGES.en['hr.ops.digest.button']).toBe('Ly executive summary');

    for (const [key, viVal] of Object.entries(HR_OPS_PULSE_MESSAGES.vi)) {
      const enVal = HR_OPS_PULSE_MESSAGES.en[key as keyof typeof HR_OPS_PULSE_MESSAGES.en];
      expect(viVal.trim(), `vi.${key}`).not.toBe('');
      expect(enVal.trim(), `en.${key}`).not.toBe('');
      expect(enVal.match(/\{\w+\}/g)?.sort() ?? [], key).toEqual(
        viVal.match(/\{\w+\}/g)?.sort() ?? [],
      );
      expect(viVal, `vi.${key}`).not.toMatch(/[\u2014\u2013]/);
      expect(enVal, `en.${key}`).not.toMatch(/[\u2014\u2013]/);
      expect(viVal, `vi.${key}`).not.toMatch(/assistant|trợ lý|chatbot|Hỏi Ly|Ask Ly/i);
      expect(enVal, `en.${key}`).not.toMatch(/assistant|trợ lý|chatbot|Hỏi Ly|Ask Ly/i);
    }

    const workspaceSrc = readFileSync(
      join(MOBILE_ROOT, 'src', 'screens', 'hr', 'HrWorkspaceScreen.tsx'),
      'utf8',
    );
    expect(workspaceSrc).toContain("id: 'hr-ops'");
    expect(workspaceSrc).toContain('canOpenHrOpsSubTab');
    expect(workspaceSrc).toContain('HrOpsCommandView');
    expect(workspaceSrc).toContain('hrOpsActionFeedScopeKey(serverUrl, orgSlug)');
    expect(workspaceSrc).toContain('hrOpsExecutiveScopeKey(serverUrl, orgSlug)');
    expect(workspaceSrc).toContain(
      '(canOpenAttendance || canOpenTeam || canOpenPeopleDocs || canOpenHrOps)',
    );

    const commandSrc = readFileSync(
      join(MOBILE_ROOT, 'src', 'screens', 'hr', 'HrOpsCommandView.tsx'),
      'utf8',
    );
    expect(commandSrc).toContain("id: 'pulse'");
    expect(commandSrc).toContain("id: 'payroll-close'");
    expect(commandSrc).toContain("id: 'recruiting'");
    expect(commandSrc).toContain('accessibilityRole="tablist"');
    expect(commandSrc).toContain('accessibilityRole="tab"');
    expect(commandSrc).toContain('canOpenHrOpsSubTab(role)');

    const pulseSrc = readFileSync(
      join(MOBILE_ROOT, 'src', 'screens', 'hr', 'HrOpsPulseSection.tsx'),
      'utf8',
    );
    expect(pulseSrc).not.toMatch(/ListEmptyComponent=\{null\}|ListFooterComponent=\{null\}/);
    expect(pulseSrc).not.toContain('exportFile');
    expect(pulseSrc).toContain('keyboardShouldPersistTaps="handled"');
    expect(pulseSrc).toContain('isTenantScopeCurrent');
    expect(pulseSrc).toContain('isScopeActive');
    expect(pulseSrc).toContain('stepUpMfa');
    expect(pulseSrc).toContain('canOpenHrOpsSubTab(role)');
    expect(pulseSrc).toContain('canOpenHrOpsSubTab(outcome.value.callerRole)');
    expect(pulseSrc).toContain('setOpsForbidden(true)');

    const i18nSrc = readFileSync(join(MOBILE_ROOT, 'src', 'i18n.ts'), 'utf8');
    expect(i18nSrc).toContain('...HR_OPS_PULSE_MESSAGES.vi');
    expect(i18nSrc).toContain('...HR_OPS_PULSE_MESSAGES.en');

    for (const rel of [
      'src/screens/hr/ops-pulse-model.ts',
      'src/screens/hr/ops-pulse-actions.ts',
      'src/screens/hr/i18n-ops-pulse.ts',
      'src/screens/hr/HrOpsCommandView.tsx',
      'src/screens/hr/HrOpsPulseSection.tsx',
      'src/screens/hr/HrWorkspaceScreen.tsx',
    ]) {
      const content = readFileSync(join(MOBILE_ROOT, rel), 'utf8');
      const firstLine = content.split('\n', 1)[0] ?? '';
      const codeOnly = content
        .split('\n')
        .filter((line) => !line.trim().startsWith('//'))
        .join('\n');

      expect(firstLine, rel).toBe('// SPDX-License-Identifier: AGPL-3.0-only');
      expect(content, rel).not.toMatch(/[\u2014\u2013]/);
      expect(codeOnly, rel).not.toMatch(/assistant|trợ lý|chatbot|Hỏi Ly|Ask Ly/i);
      expect(content, rel).not.toMatch(/\bconsole\.(log|info|debug|warn|error|trace)\b/);
      expect(content, rel).not.toMatch(
        /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i,
      );
      expect(codeOnly, rel).not.toMatch(/@ludy\/kernel-contract|@ludy\/l10n-vn/);
      expect(codeOnly, rel).not.toMatch(
        /AsyncStorage|async-storage|localStorage|sessionStorage|expo-secure-store|expo-file-system|WebView|Linking\.openURL/,
      );
    }
  });
});
