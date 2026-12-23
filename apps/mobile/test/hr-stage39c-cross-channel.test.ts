// SPDX-License-Identifier: AGPL-3.0-only
// Stage 39C Slice 5 (S39C-5, #10859): Mobile cross-channel security & compliance suite covering:
//   - Zero new apps/mobile/package.json dependencies (pinned dependency audit)
//   - Zero @ludy/kernel-contract and @ludy/l10n-vn imports across all apps/mobile/src/**
//   - 5-trigger cache purge (['hr', 'self-commission'] and ['hr', 'commission-approvals']) +
//     gcTime: 0 / AppState / session.subscribe / host-view wiring
//   - Strict manager & rep salary isolation, zero-setup self auto-hide, anti-self-approval UI guardrails
//   - AI-off deterministic 3-check (llmCost: 0) & Art. 102 carryover brief + Ops Pulse / deep-link routing
//   - minHeight: 48 touch targets on commission views (zero raw Pressable/TouchableOpacity)
//   - Strict Vy-only #1210 compliance (zero "Hoi Ly" / "Ask Ly" buttons or coworker chat drawers)
//   - Strict vi/en i18n parity, full Vietnamese diacritics, zero em/en dashes, and mobile hygiene rules
import type { LudyClient } from '@ludy/client';
import { QueryClient } from '@tanstack/react-query';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { createTranslator, type MessageKey } from '../src/i18n.ts';
import { parseNativePushRoute } from '../src/push/deep-link.ts';
import {
  approveHrCommissionStatementLine,
  loadHrCommissionStatementsForApproval,
  loadHrSelfCommissionStatement,
  rejectHrCommissionStatementLine,
  requestHrCommissionBrief,
} from '../src/screens/hr/commission-actions.ts';
import {
  COMMISSION_CACHE_PURGE_TRIGGERS,
  HR_COMMISSION_APPROVAL_QUERY_PREFIX,
  HR_SELF_COMMISSION_QUERY_PREFIX,
  buildDeterministicCommissionBrief,
  buildDeterministicCommissionChecks,
  canOwnerManageCommissionQueue,
  hrCommissionApprovalQueryKey,
  hrSelfCommissionQueryKey,
  purgeCommissionApprovalQueries,
  purgeCommissionQueriesForTrigger,
  purgeSelfCommissionQueries,
  resolveCommissionLinePermissions,
  shouldShowSelfCommissionSection,
  type HrCommissionPlanView,
  type HrCommissionStatementLineView,
  type HrCommissionStatementSummary,
  type HrSelfCommissionStatementListResult,
} from '../src/screens/hr/commission-model.ts';
import { HR_COMMISSION_MESSAGES } from '../src/screens/hr/i18n-commission.ts';
import { HR_OPS_PULSE_MESSAGES } from '../src/screens/hr/i18n-ops-pulse.ts';
import {
  actionFeedBriefMessageKey,
  actionFeedItemTitleKey,
  resolveActionFeedNavigation,
} from '../src/screens/hr/ops-pulse-model.ts';

const MOBILE_ROOT = join(import.meta.dirname, '..');
const MOBILE_SRC = join(MOBILE_ROOT, 'src');

const LE_ID = '00000000-0000-4000-8000-000000039c01';
const EMP_1 = '00000000-0000-4000-8000-000000039c11';
const EMP_2 = '00000000-0000-4000-8000-000000039c12';
const DEPT_SALES_ID = '00000000-0000-4000-8000-000000039c21';
const PLAN_ID = '00000000-0000-4000-8000-000000039c31';
const LINE_1 = '00000000-0000-4000-8000-000000039c41';
const LINE_2 = '00000000-0000-4000-8000-000000039c42';
const LINE_3 = '00000000-0000-4000-8000-000000039c43';
const ORDER_1 = '00000000-0000-4000-8000-000000039c51';
const ORDER_2 = '00000000-0000-4000-8000-000000039c52';
const USER_OWNER = '00000000-0000-4000-8000-000000039c61';
const USER_MGR = '00000000-0000-4000-8000-000000039c62';
const USER_OTHER = '00000000-0000-4000-8000-000000039c63';

const STAGE_39C_MOBILE_FILES = [
  'src/screens/hr/HrSelfCommissionSection.tsx',
  'src/screens/hr/HrCommissionApprovalSection.tsx',
  'src/screens/hr/HrSelfGrowthView.tsx',
  'src/screens/hr/HrTeamConsoleView.tsx',
  'src/screens/hr/HrOpsCommandView.tsx',
  'src/screens/hr/HrWorkspaceScreen.tsx',
  'src/screens/hr/commission-model.ts',
  'src/screens/hr/commission-actions.ts',
  'src/screens/hr/i18n-commission.ts',
  'src/screens/hr/i18n-ops-pulse.ts',
  'src/screens/hr/ops-pulse-model.ts',
] as const;

const PINNED_MOBILE_DEPENDENCIES = [
  '@ludy/client',
  '@tanstack/react-query',
  'expo',
  'expo-audio',
  'expo-crypto',
  'expo-file-system',
  'expo-local-authentication',
  'expo-secure-store',
  'expo-web-browser',
  'react',
  'react-native',
] as const;

const PINNED_MOBILE_DEV_DEPENDENCIES = ['@types/react'] as const;

const VI_DIACRITIC_RE =
  /[àáạảãâầấậẩẫăằắặẳẵèéẹẻẽêềếệểễìíịỉĩòóọỏõôồốộổỗơờớợởỡùúụủũưừứựửữỳýỵỷỹđ]/i;
const ASCII_STRIPPED_VI_RE =
  /\b(hoa hong|sao ke|thu hoi|dong bo|bang luong|chi tieu|nhan vien|quan ly|duyet|cong no)\b/i;

function stripJsComments(source: string): string {
  return source.replace(
    /("(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|`(?:[^`\\]|\\.)*`)|\/\*[\s\S]*?\*\/|\/\/[^\n]*/g,
    (_match, stringLiteral: string | undefined) => stringLiteral ?? '',
  );
}

function collectSourceFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      files.push(...collectSourceFiles(full));
    } else if (full.endsWith('.ts') || full.endsWith('.tsx')) {
      files.push(full);
    }
  }
  return files;
}

function extractPlaceholders(text: string): string[] {
  return [...new Set([...text.matchAll(/\{([a-zA-Z0-9_]+)(?=\s*[,}])/g)].map((m) => m[1]!))].sort();
}

function makePlan(overrides?: Partial<HrCommissionPlanView>): HrCommissionPlanView {
  return {
    id: PLAN_ID,
    legalEntityId: LE_ID,
    name: 'Chính sách hoa hồng B2B Q4',
    presetKind: 'progressive_tiers',
    recognitionBasis: 'collected_131',
    revenueBasis: 'subtotal_ex_vat',
    flatRatePct: null,
    tiers: [
      { minVnd: '0', maxVnd: '100000000', ratePct: '3' },
      { minVnd: '100000000', maxVnd: null, ratePct: '5' },
    ],
    defaultClawbackEnabled: true,
    departmentId: DEPT_SALES_ID,
    departmentName: 'Kinh doanh Miền Nam',
    employeeId: null,
    employeeName: null,
    isDefault: true,
    active: true,
    effectiveFrom: '2026-01-01',
    effectiveTo: null,
    note: null,
    createdBy: USER_OWNER,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    ...overrides,
  };
}

function makeLine(
  overrides?: Partial<HrCommissionStatementLineView>,
): HrCommissionStatementLineView {
  return {
    id: LINE_1,
    legalEntityId: LE_ID,
    periodMonth: '2026-12',
    employeeId: EMP_1,
    employeeName: 'Nguyễn Minh Anh',
    departmentId: DEPT_SALES_ID,
    departmentName: 'Kinh doanh Miền Nam',
    planId: PLAN_ID,
    planName: 'Chính sách hoa hồng B2B Q4',
    lineKind: 'commission',
    sourceKind: 'crm_sales_order',
    sourceOrderId: ORDER_1,
    sourceOrderNumber: 'SO-2026-1201',
    sourceDealId: null,
    orderDate: '2026-12-10',
    settlementState: 'paid',
    splitPct: '100',
    eligibleRevenueVnd: '120000000',
    quotaTargetVnd: '100000000',
    quotaAttainmentPct: '120',
    effectiveRatePct: '5',
    commissionAmountVnd: '6000000',
    clawbackOfLineId: null,
    status: 'draft',
    note: null,
    decisionNote: null,
    reviewedBy: null,
    reviewedAt: null,
    payrollRunId: null,
    syncedAt: null,
    createdBy: USER_OTHER,
    createdAt: '2026-12-20T09:00:00.000Z',
    updatedAt: '2026-12-20T09:00:00.000Z',
    ...overrides,
  };
}

function makeSummary(
  overrides?: Partial<HrCommissionStatementSummary>,
): HrCommissionStatementSummary {
  return {
    draftCount: 1,
    approvedCount: 0,
    rejectedCount: 0,
    cancelledCount: 0,
    syncedCount: 0,
    unsyncedApprovedCount: 0,
    eligibleRevenueVnd: '150000000',
    grossCommissionVnd: '6000000',
    totalClawbackVnd: '0',
    rawNetVnd: '6000000',
    payableCommissionVnd: '6000000',
    carryoverClawbackVnd: '0',
    art102FloorApplied: false,
    ...overrides,
  };
}

describe('HR Stage 39C S39C-5 Mobile cross-channel security & compliance verification (#10859)', () => {
  it('enforces zero new apps/mobile/package.json dependencies', () => {
    const pkg = JSON.parse(readFileSync(join(MOBILE_ROOT, 'package.json'), 'utf8')) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    expect(Object.keys(pkg.dependencies ?? {}).sort()).toEqual([...PINNED_MOBILE_DEPENDENCIES].sort());
    expect(Object.keys(pkg.devDependencies ?? {}).sort()).toEqual(
      [...PINNED_MOBILE_DEV_DEPENDENCIES].sort(),
    );
  });

  it('enforces 5-trigger cache purge for self-commission and commission-approvals plus gcTime:0 and lifecycle wiring', () => {
    expect([...HR_SELF_COMMISSION_QUERY_PREFIX]).toEqual(['hr', 'self-commission']);
    expect([...HR_COMMISSION_APPROVAL_QUERY_PREFIX]).toEqual(['hr', 'commission-approvals']);
    expect([...COMMISSION_CACHE_PURGE_TRIGGERS]).toEqual([
      'tab-leave',
      'app-background',
      'org-switch',
      'session-revoked',
      'not-linked',
    ]);

    const qc = new QueryClient();
    const selfKey = hrSelfCommissionQueryKey('https://api.example.test', 'hoa-mai', USER_MGR, '2026-12');
    const approvalKey = hrCommissionApprovalQueryKey(
      'https://api.example.test',
      'hoa-mai',
      USER_MGR,
      'manager',
      '2026-12',
      'draft',
      'all',
      DEPT_SALES_ID,
    );

    for (const trigger of COMMISSION_CACHE_PURGE_TRIGGERS) {
      qc.setQueryData(selfKey, { items: [makeLine()] });
      qc.setQueryData(approvalKey, { items: [makeLine()] });

      purgeCommissionQueriesForTrigger(qc, trigger, { includeApproval: true });

      expect(
        qc.getQueriesData({ queryKey: [...HR_SELF_COMMISSION_QUERY_PREFIX] }),
        `${trigger} purges self-commission cache`,
      ).toHaveLength(0);
      expect(
        qc.getQueriesData({ queryKey: [...HR_COMMISSION_APPROVAL_QUERY_PREFIX] }),
        `${trigger} purges commission-approvals cache`,
      ).toHaveLength(0);
    }

    // Default not-linked trigger purges self-commission while preserving approval queue for unlinked L1 managers
    qc.setQueryData(selfKey, { items: [makeLine()] });
    qc.setQueryData(approvalKey, { items: [makeLine()] });
    purgeCommissionQueriesForTrigger(qc, 'not-linked');
    expect(qc.getQueriesData({ queryKey: [...HR_SELF_COMMISSION_QUERY_PREFIX] })).toHaveLength(0);
    expect(qc.getQueriesData({ queryKey: [...HR_COMMISSION_APPROVAL_QUERY_PREFIX] })).toHaveLength(1);
    purgeCommissionApprovalQueries(qc);
    expect(qc.getQueriesData({ queryKey: [...HR_COMMISSION_APPROVAL_QUERY_PREFIX] })).toHaveLength(0);

    qc.setQueryData(selfKey, { items: [makeLine()] });
    purgeSelfCommissionQueries(qc);
    expect(qc.getQueriesData({ queryKey: [...HR_SELF_COMMISSION_QUERY_PREFIX] })).toHaveLength(0);

    // Static wiring checks across Mobile commission views and host workspace
    const selfSrc = stripJsComments(
      readFileSync(join(MOBILE_ROOT, 'src/screens/hr/HrSelfCommissionSection.tsx'), 'utf8'),
    );
    expect(selfSrc, 'HrSelfCommissionSection sets gcTime: 0').toContain('gcTime: 0');
    expect(selfSrc, 'HrSelfCommissionSection subscribes AppState').toContain('AppState');
    expect(selfSrc, 'HrSelfCommissionSection subscribes session').toContain('session.subscribe');
    expect(selfSrc, 'HrSelfCommissionSection purges self cache').toContain('purgeSelfCommissionQueries');

    const approvalSrc = stripJsComments(
      readFileSync(join(MOBILE_ROOT, 'src/screens/hr/HrCommissionApprovalSection.tsx'), 'utf8'),
    );
    expect(approvalSrc, 'HrCommissionApprovalSection sets gcTime: 0').toContain('gcTime: 0');
    expect(approvalSrc, 'HrCommissionApprovalSection subscribes AppState').toContain('AppState');
    expect(approvalSrc, 'HrCommissionApprovalSection subscribes session').toContain('session.subscribe');
    expect(approvalSrc, 'HrCommissionApprovalSection purges approval cache').toContain(
      'purgeCommissionApprovalQueries',
    );

    const workspaceSrc = stripJsComments(
      readFileSync(join(MOBILE_ROOT, 'src/screens/hr/HrWorkspaceScreen.tsx'), 'utf8'),
    );
    expect(workspaceSrc).toContain('purgeSelfCommissionQueries');
    expect(workspaceSrc).toContain('purgeCommissionApprovalQueries');
    expect(workspaceSrc).toContain('HR_SELF_COMMISSION_QUERY_PREFIX');
    expect(workspaceSrc).toContain('HR_COMMISSION_APPROVAL_QUERY_PREFIX');
  });

  it('enforces strict manager/rep salary isolation, zero-setup auto-hide, anti-self-approval guardrails, and offline 0-RPC guards', async () => {
    // Zero-setup auto-hide for non-sales reps with no active plan and no lines
    const unusedSelf: HrSelfCommissionStatementListResult = {
      employeeId: EMP_1,
      periodMonth: '2026-12',
      activePlan: null,
      summary: makeSummary({ draftCount: 0, grossCommissionVnd: '0', payableCommissionVnd: '0', rawNetVnd: '0' }),
      items: [],
    };
    expect(shouldShowSelfCommissionSection(null)).toBe(false);
    expect(shouldShowSelfCommissionSection(unusedSelf)).toBe(false);
    expect(shouldShowSelfCommissionSection({ ...unusedSelf, activePlan: makePlan() })).toBe(true);
    expect(shouldShowSelfCommissionSection({ ...unusedSelf, items: [makeLine()] })).toBe(true);

    // Owner/admin vs member/viewer role checks
    expect(canOwnerManageCommissionQueue('owner')).toBe(true);
    expect(canOwnerManageCommissionQueue('admin')).toBe(true);
    expect(canOwnerManageCommissionQueue('member')).toBe(false);
    expect(canOwnerManageCommissionQueue('viewer')).toBe(false);

    // Anti-self-approval UI guardrails for L1 manager (blocks both own line and self-created line)
    const ownLine = makeLine({ employeeId: EMP_1, createdBy: USER_OTHER });
    const createdByMgrLine = makeLine({ employeeId: EMP_2, createdBy: USER_MGR });
    const subordinateLine = makeLine({ employeeId: EMP_2, createdBy: USER_OTHER });

    expect(
      resolveCommissionLinePermissions(ownLine, {
        role: 'member',
        userId: USER_MGR,
        selfEmployeeId: EMP_1,
      }),
    ).toMatchObject({ canApprove: false, canReject: false, isSelfOwnLine: true, isSelfBlocked: true });
    expect(
      resolveCommissionLinePermissions(createdByMgrLine, {
        role: 'member',
        userId: USER_MGR,
        selfEmployeeId: EMP_1,
      }),
    ).toMatchObject({
      canApprove: false,
      canReject: true,
      isSelfOwnLine: false,
      isSelfCreated: true,
      isSelfBlocked: true,
    });
    expect(
      resolveCommissionLinePermissions(subordinateLine, {
        role: 'member',
        userId: USER_MGR,
        selfEmployeeId: EMP_1,
      }),
    ).toMatchObject({ canApprove: true, canReject: true, isSelfBlocked: false });
    expect(
      resolveCommissionLinePermissions(ownLine, {
        role: 'owner',
        userId: USER_MGR,
        selfEmployeeId: EMP_1,
      }),
    ).toMatchObject({
      canApprove: true,
      canReject: true,
      isSelfOwnLine: true,
      isSoleOwnerSelfAdvisory: true,
    });

    // Offline blocks all commission actions with 0 RPC calls
    const rpcSpy = vi.fn();
    const fakeClient = {
      hr: {
        self: { commission: { statement: { list: rpcSpy } } },
        commission: {
          statement: { list: rpcSpy, approve: rpcSpy, reject: rpcSpy },
          brief: rpcSpy,
        },
      },
    } as unknown as LudyClient;
    expect((await loadHrSelfCommissionStatement({ client: fakeClient, isOffline: true })).ok).toBe(false);
    expect((await loadHrCommissionStatementsForApproval({ client: fakeClient, isOffline: true })).ok).toBe(
      false,
    );
    expect((await approveHrCommissionStatementLine({ client: fakeClient, isOffline: true }, LINE_1)).ok).toBe(
      false,
    );
    expect(
      (await rejectHrCommissionStatementLine({ client: fakeClient, isOffline: true }, LINE_1, 'Reason')).ok,
    ).toBe(false);
    expect((await requestHrCommissionBrief({ client: fakeClient, isOffline: true }, { lang: 'vi' })).ok).toBe(
      false,
    );
    expect(rpcSpy).not.toHaveBeenCalled();

    // Static salary isolation audit across HrTeamConsoleView and all Stage 39C commission files
    const teamConsoleSrc = stripJsComments(
      readFileSync(join(MOBILE_ROOT, 'src/screens/hr/HrTeamConsoleView.tsx'), 'utf8'),
    );
    expect(teamConsoleSrc).toContain('HrCommissionApprovalSection');
    expect(teamConsoleSrc).not.toMatch(
      /branchCost|payroll\.runs|payroll\.employment|payroll\.line|attendancePay\.preview|syncPayroll|exportXlsx|baseWage|grossVnd|employerCostVnd/,
    );

    for (const rel of [
      'src/screens/hr/commission-model.ts',
      'src/screens/hr/commission-actions.ts',
      'src/screens/hr/HrSelfCommissionSection.tsx',
      'src/screens/hr/HrCommissionApprovalSection.tsx',
    ]) {
      const code = stripJsComments(readFileSync(join(MOBILE_ROOT, rel), 'utf8'));
      expect(code, `${rel} zero salary/payroll references`).not.toMatch(
        /payslip|payroll_employment|baseSalary|grossSalary|netSalary|bhxh|pitAmount|branchPayrollCost/i,
      );
    }
  });

  it('enforces AI-off deterministic 3-check (llmCost:0), Art. 102 brief, Ops Pulse watch parity, and minHeight:48 touch targets', () => {
    const items: HrCommissionStatementLineView[] = [
      makeLine({ id: LINE_1, sourceOrderId: ORDER_1, settlementState: 'unpaid', splitPct: '60', status: 'draft' }),
      makeLine({
        id: LINE_2,
        employeeId: EMP_2,
        sourceOrderId: ORDER_1,
        settlementState: 'paid',
        splitPct: '50',
        status: 'approved',
      }),
      makeLine({
        id: LINE_3,
        sourceOrderId: ORDER_2,
        settlementState: 'cancelled',
        splitPct: '100',
        status: 'approved',
      }),
    ];

    const checks = buildDeterministicCommissionChecks(items);
    expect(checks.map((c) => c.code)).toEqual([
      'unpaid_order_commission_risk',
      'duplicate_or_cancelled_order_clawback',
      'commission_pool_margin_spike',
    ]);
    expect(checks.every((c) => c.llmCost === 0)).toBe(true);
    expect(checks[0]!.severity).toBe('warn');
    expect(checks[1]!.severity).toBe('warn');

    const detBrief = buildDeterministicCommissionBrief({
      legalEntityId: LE_ID,
      periodMonth: '2026-12',
      scope: 'org',
      items,
      summary: makeSummary({
        grossCommissionVnd: '6000000',
        totalClawbackVnd: '-8000000',
        rawNetVnd: '-2000000',
        payableCommissionVnd: '0',
        carryoverClawbackVnd: '2000000',
        art102FloorApplied: true,
      }),
      locale: 'vi',
      reason: 'off',
    });
    expect(detBrief.tainted).toBe(true);
    expect(detBrief.humanApprovalRequired).toBe(true);
    expect(detBrief.ai).toEqual({ ok: false, reason: 'off' });
    expect(detBrief.checks.every((c) => c.llmCost === 0)).toBe(true);
    expect(detBrief.highlights.some((h) => h.includes('Điều 102'))).toBe(true);

    // Ops Pulse watch keys & native push deep-link parity
    expect(actionFeedItemTitleKey('commission-pending-approval')).toBe(
      'hr.ops.feed.items.commission-pending-approval',
    );
    expect(actionFeedItemTitleKey('commission-clawback-review')).toBe(
      'hr.ops.feed.items.commission-clawback-review',
    );
    expect(actionFeedBriefMessageKey('commissionPendingApproval')).toBe(
      'hr.ops.feed.brief.commissionPendingApproval',
    );
    expect(actionFeedBriefMessageKey('commissionClawbackReview')).toBe(
      'hr.ops.feed.brief.commissionClawbackReview',
    );
    expect(
      resolveActionFeedNavigation(
        {
          id: 'commission-pending-approval',
          category: 'commission_pending_approval',
          href: '/hr/employees',
        },
        { canOpenTeam: true },
      ),
    ).toEqual({ kind: 'web-only', guidanceKey: 'hr.ops.feed.guidance.employees' });
    expect(
      resolveActionFeedNavigation(
        {
          id: 'commission-clawback-review',
          category: 'commission_clawback_review',
          href: '/hr/employees',
        },
        { canOpenTeam: true },
      ),
    ).toEqual({ kind: 'web-only', guidanceKey: 'hr.ops.feed.guidance.employees' });

    expect(
      parseNativePushRoute({ path: '/hoa-mai/hr/employees?tab=approvals&section=commissions' }),
    ).toEqual({
      kind: 'hr',
      orgSlug: 'hoa-mai',
      tab: 'team',
    });
    expect(parseNativePushRoute({ path: '/hoa-mai/hr/my?tab=commissions' })).toBeNull();

    // Touch targets (minHeight: 48) in shared primitives and zero raw Pressable/Touchable in commission screens
    const partsSrc = readFileSync(join(MOBILE_ROOT, 'src/ui/parts.tsx'), 'utf8');
    const themeSrc = readFileSync(join(MOBILE_ROOT, 'src/ui/theme.ts'), 'utf8');
    expect(partsSrc).toContain('minHeight: 48');
    expect(themeSrc).toContain('minHeight: 48');
    for (const rel of [
      'src/screens/hr/HrSelfCommissionSection.tsx',
      'src/screens/hr/HrCommissionApprovalSection.tsx',
    ]) {
      const src = stripJsComments(readFileSync(join(MOBILE_ROOT, rel), 'utf8'));
      expect(src, `${rel} must use minHeight:48 UI primitives, not raw Pressable`).not.toMatch(
        /<Pressable|<TouchableOpacity|<TouchableHighlight/,
      );
    }
  });

  it('enforces Vy-only #1210 compliance, strict vi/en i18n parity, and full apps/mobile/src hygiene rules', () => {
    // #1210 Vy-only & zero em/en dash audit across all Stage 39C Mobile files
    for (const rel of STAGE_39C_MOBILE_FILES) {
      const code = stripJsComments(readFileSync(join(MOBILE_ROOT, rel), 'utf8'));
      expect(code, `${rel} no Hoi Ly / Ask Ly / coworker chat (#1210)`).not.toMatch(
        /Hỏi Ly|Ask Ly|trợ lý Ly|assistant Ly|coworker-chat-drawer|ly-chat-drawer|chatbot/i,
      );
      expect(code, `${rel} no em/en dashes`).not.toMatch(/[\u2014\u2013]/);
      expect(code, `${rel} no Buffer usage in Hermes mobile`).not.toMatch(/\bBuffer\./);
    }

    // Strict vi/en i18n parity across HR_COMMISSION_MESSAGES and S39C Ops Pulse keys
    const viKeys = Object.keys(HR_COMMISSION_MESSAGES.vi).sort();
    const enKeys = Object.keys(HR_COMMISSION_MESSAGES.en).sort();
    expect(viKeys).toEqual(enKeys);
    expect(viKeys.length).toBeGreaterThan(100);

    const tVi = createTranslator('vi');
    const tEn = createTranslator('en');
    const opsPulseKeys = [
      'hr.ops.feed.items.commission-pending-approval',
      'hr.ops.feed.items.commission-clawback-review',
      'hr.ops.feed.brief.commissionPendingApproval',
      'hr.ops.feed.brief.commissionClawbackReview',
    ] as const;

    const pairs: Array<{ key: MessageKey; vi: string; en: string }> = [
      ...viKeys.map((k) => {
        const msgKey = k as keyof typeof HR_COMMISSION_MESSAGES.vi;
        return {
          key: msgKey,
          vi: HR_COMMISSION_MESSAGES.vi[msgKey],
          en: HR_COMMISSION_MESSAGES.en[msgKey],
        };
      }),
      ...opsPulseKeys.map((k) => ({
        key: k,
        vi: HR_OPS_PULSE_MESSAGES.vi[k],
        en: HR_OPS_PULSE_MESSAGES.en[k],
      })),
    ];

    let withDiacritics = 0;
    for (const pair of pairs) {
      expect(pair.vi.trim().length, `${pair.key} vi non-empty`).toBeGreaterThan(0);
      expect(pair.en.trim().length, `${pair.key} en non-empty`).toBeGreaterThan(0);
      expect(tVi(pair.key).trim().length, `${pair.key} translator vi`).toBeGreaterThan(0);
      expect(tEn(pair.key).trim().length, `${pair.key} translator en`).toBeGreaterThan(0);
      expect(extractPlaceholders(pair.vi), `${pair.key} placeholder parity`).toEqual(
        extractPlaceholders(pair.en),
      );
      expect(pair.vi, `${pair.key} vi no em/en dash`).not.toMatch(/[\u2014\u2013]/);
      expect(pair.en, `${pair.key} en no em/en dash`).not.toMatch(/[\u2014\u2013]/);
      expect(pair.vi, `${pair.key} vi full diacritics`).not.toMatch(ASCII_STRIPPED_VI_RE);
      expect(pair.vi, `${pair.key} vi #1210`).not.toMatch(/Hỏi Ly|Ask Ly|trợ lý|chatbot/i);
      expect(pair.en, `${pair.key} en #1210`).not.toMatch(/Hỏi Ly|Ask Ly|assistant|chatbot/i);
      if (VI_DIACRITIC_RE.test(pair.vi)) withDiacritics += 1;
    }
    expect(withDiacritics / pairs.length).toBeGreaterThanOrEqual(0.95);

    // Full hygiene.test.ts compliance across ALL apps/mobile/src/**
    const allSrcFiles = collectSourceFiles(MOBILE_SRC);
    expect(allSrcFiles.length).toBeGreaterThan(0);
    for (const full of allSrcFiles) {
      const rel = full.slice(MOBILE_ROOT.length + 1);
      const code = stripJsComments(readFileSync(full, 'utf8'));
      expect(code, `${rel} must not import @ludy/kernel-contract`).not.toContain(
        '@ludy/kernel-contract',
      );
      expect(code, `${rel} must not import @ludy/l10n-vn`).not.toContain('@ludy/l10n-vn');
      expect(code, `${rel} must not use forbidden storage`).not.toMatch(
        /\b(AsyncStorage|localStorage|sessionStorage|expo-sqlite|MMKV)\b/,
      );
      expect(code, `${rel} must not use forbidden browser/webview APIs`).not.toMatch(
        /\b(WebView|Linking\.openURL|InAppBrowser)\b/,
      );
      expect(code, `${rel} must not call console.*`).not.toMatch(
        /\bconsole\.(log|info|debug|warn|error|trace)\s*\(/,
      );
      if (rel !== 'src/platform/secure-store.ts') {
        expect(code, `${rel} must not import expo-secure-store`).not.toContain('expo-secure-store');
      }
      if (rel !== 'src/platform/audio-file-port.ts') {
        expect(code, `${rel} must not import expo-file-system`).not.toContain('expo-file-system');
      }
    }
  });
});
