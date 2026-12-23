// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Stage 39C Slice 4 (issue #10858): Mobile Sales Commission Statement,
// Owner & L1 Manager Approval View, strict salary isolation, Art. 102 floor/carryover display,
// anti-self-approval UI guardrails, deterministic Ly risk badges & AI-off brief fallback,
// 5-trigger cache purge, minHeight: 48 touch targets, @ludy/kernel-contract Zod sync,
// i18n parity, and #1210 Vy-only compliance.

import type { LudyClient } from '@ludy/client';
import { QueryClient } from '@tanstack/react-query';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { createTranslator } from '../src/i18n.ts';
import {
  approveHrCommissionStatementLine,
  loadHrCommissionStatementsForApproval,
  loadHrSelfCommissionStatement,
  rejectHrCommissionStatementLine,
  requestHrCommissionBrief,
} from '../src/screens/hr/commission-actions.ts';
import {
  buildCommissionApprovalListInput,
  buildCommissionApproveInput,
  buildCommissionBriefInput,
  buildCommissionRejectInput,
  buildDeterministicCommissionBrief,
  buildDeterministicCommissionChecks,
  buildSelfCommissionListInput,
  canOwnerManageCommissionQueue,
  classifyCommissionError,
  COMMISSION_CACHE_PURGE_TRIGGERS,
  commissionBriefAiReasonMessageKey,
  commissionCheckCodeMessageKey,
  commissionFailureMessageKey,
  commissionLineKindBadgeTone,
  commissionLineKindMessageKey,
  commissionPresetMessageKey,
  commissionRecognitionMessageKey,
  commissionRevenueBasisMessageKey,
  commissionSettlementBadgeTone,
  commissionSettlementMessageKey,
  commissionSourceKindMessageKey,
  commissionStatusBadgeTone,
  commissionStatusMessageKey,
  countSelfCommissionTotalLines,
  flattenSelfCommissionPages,
  formatCommissionMoney,
  formatCommissionPercent,
  HR_COMMISSION_APPROVAL_QUERY_PREFIX,
  HR_COMMISSION_DECISION_NOTE_MAX,
  HR_SELF_COMMISSION_PAGE_SIZE,
  HR_SELF_COMMISSION_QUERY_PREFIX,
  hrCommissionApprovalQueryKey,
  hrCommissionApprovalScopeKey,
  hrSelfCommissionQueryKey,
  hrSelfCommissionScopeKey,
  isNegativeMoney,
  isNonZeroMoney,
  isProgressiveCommissionTier,
  nextSelfCommissionPageCursor,
  parsePctToMilliUnits,
  parseSignedMoneyToMinorUnits,
  purgeCommissionApprovalQueries,
  purgeCommissionQueriesForTrigger,
  purgeSelfCommissionQueries,
  resolveCommissionApprovalVisibleData,
  resolveCommissionBriefFailureAction,
  resolveCommissionLinePermissions,
  shouldShowSelfCommissionListErrorBanner,
  shouldShowSelfCommissionSection,
  type HrCommissionPlanView,
  type HrCommissionStatementLineView,
  type HrCommissionStatementSummary,
  type HrSelfCommissionStatementListResult,
} from '../src/screens/hr/commission-model.ts';
import { HR_COMMISSION_MESSAGES } from '../src/screens/hr/i18n-commission.ts';
import { actionFeedBriefMessageKey, actionFeedItemTitleKey } from '../src/screens/hr/ops-pulse-model.ts';

interface SafeParseResult {
  success: boolean;
  error?: unknown;
}

interface ContractSchema {
  safeParse: (value: unknown) => SafeParseResult;
}

interface HrStage39cContractExports {
  zHrSelfCommissionStatementList: ContractSchema;
  zHrSelfCommissionStatementListResult: ContractSchema;
  zHrCommissionStatementList: ContractSchema;
  zHrCommissionStatementApprove: ContractSchema;
  zHrCommissionStatementReject: ContractSchema;
  zHrCommissionBriefAsk: ContractSchema;
}

const MOBILE_ROOT = join(import.meta.dirname, '..');
const REPO_ROOT = join(MOBILE_ROOT, '..', '..');

const LINE_ID_1 = '00000000-0000-4000-8000-000000039c01';
const LINE_ID_2 = '00000000-0000-4000-8000-000000039c02';
const LINE_ID_3 = '00000000-0000-4000-8000-000000039c03';
const EMPLOYEE_ID_1 = '00000000-0000-4000-8000-000000039c11';
const EMPLOYEE_ID_2 = '00000000-0000-4000-8000-000000039c12';
const DEPT_SALES_ID = '00000000-0000-4000-8000-000000039c21';
const LEGAL_ENTITY_ID = '00000000-0000-4000-8000-000000039c31';
const PLAN_ID = '00000000-0000-4000-8000-000000039c41';
const ORDER_ID_1 = '00000000-0000-4000-8000-000000039c51';
const ORDER_ID_2 = '00000000-0000-4000-8000-000000039c52';
const USER_OWNER_ID = '00000000-0000-4000-8000-000000039c61';
const USER_MANAGER_ID = '00000000-0000-4000-8000-000000039c62';
const USER_OTHER_ID = '00000000-0000-4000-8000-000000039c63';

interface PackageManifest {
  exports?: Record<string, string | { default?: string; import?: string }>;
  main?: string;
}

function resolvePackageEntry(packageRelDir: string): string {
  const pkgDir = join(REPO_ROOT, packageRelDir);
  const pkg = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8')) as PackageManifest;
  const rootExport = pkg.exports?.['.'];
  const relEntry =
    typeof rootExport === 'string'
      ? rootExport
      : (rootExport?.import ?? rootExport?.default ?? pkg.main ?? './src/index.ts');
  return pathToFileURL(join(pkgDir, relEntry)).href;
}

async function loadContractModule(): Promise<HrStage39cContractExports> {
  return (await import(resolvePackageEntry('packages/kernel-contract'))) as HrStage39cContractExports;
}

function makePlan(overrides: Partial<HrCommissionPlanView> = {}): HrCommissionPlanView {
  return {
    id: PLAN_ID,
    legalEntityId: LEGAL_ENTITY_ID,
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
    createdBy: USER_OWNER_ID,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    ...overrides,
  };
}

function makeLine(
  overrides: Partial<HrCommissionStatementLineView> = {},
): HrCommissionStatementLineView {
  return {
    id: LINE_ID_1,
    legalEntityId: LEGAL_ENTITY_ID,
    periodMonth: '2026-12',
    employeeId: EMPLOYEE_ID_1,
    employeeName: 'Nguyễn Minh Anh',
    departmentId: DEPT_SALES_ID,
    departmentName: 'Kinh doanh Miền Nam',
    planId: PLAN_ID,
    planName: 'Chính sách hoa hồng B2B Q4',
    lineKind: 'commission',
    sourceKind: 'crm_sales_order',
    sourceOrderId: ORDER_ID_1,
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
    createdBy: USER_OTHER_ID,
    createdAt: '2026-12-20T09:00:00.000Z',
    updatedAt: '2026-12-20T09:00:00.000Z',
    ...overrides,
  };
}

function makeSummary(
  overrides: Partial<HrCommissionStatementSummary> = {},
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

function makeMockClient(overrides: {
  selfList?: ReturnType<typeof vi.fn>;
  approvalList?: ReturnType<typeof vi.fn>;
  approve?: ReturnType<typeof vi.fn>;
  reject?: ReturnType<typeof vi.fn>;
  brief?: ReturnType<typeof vi.fn>;
}): LudyClient {
  return {
    hr: {
      self: {
        commission: {
          statement: {
            list:
              overrides.selfList ??
              vi.fn(async () => ({
                employeeId: EMPLOYEE_ID_1,
                periodMonth: '2026-12',
                activePlan: makePlan(),
                summary: makeSummary(),
                items: [makeLine()],
              })),
          },
        },
      },
      commission: {
        statement: {
          list:
            overrides.approvalList ??
            vi.fn(async () => ({
              legalEntityId: LEGAL_ENTITY_ID,
              periodMonth: '2026-12',
              summary: makeSummary(),
              items: [makeLine()],
            })),
          approve:
            overrides.approve ??
            vi.fn(async () => ({
              lineId: LINE_ID_1,
              periodMonth: '2026-12',
              employeeId: EMPLOYEE_ID_1,
              lineKind: 'commission',
              status: 'approved',
              commissionAmountVnd: '6000000',
              effectiveRatePct: '5',
            })),
          reject:
            overrides.reject ??
            vi.fn(async () => ({
              lineId: LINE_ID_1,
              periodMonth: '2026-12',
              employeeId: EMPLOYEE_ID_1,
              lineKind: 'commission',
              status: 'rejected',
              commissionAmountVnd: '6000000',
              effectiveRatePct: '5',
            })),
        },
        brief:
          overrides.brief ??
          vi.fn(async () =>
            buildDeterministicCommissionBrief({
              legalEntityId: LEGAL_ENTITY_ID,
              periodMonth: '2026-12',
              scope: 'org',
              items: [makeLine()],
              summary: makeSummary(),
              locale: 'vi',
              reason: 'ok',
            }),
          ),
      },
    },
  } as unknown as LudyClient;
}

describe('Stage 39C contract Zod schema alignment', () => {
  it('builds payloads that validate cleanly against @ludy/kernel-contract Stage 39C schemas', async () => {
    const contract = await loadContractModule();

    const selfInput = buildSelfCommissionListInput({
      periodMonth: '2026-12',
      status: 'approved',
      cursor: LINE_ID_1,
      limit: 500, // clamped to 200
    });
    expect(selfInput.limit).toBe(200);
    expect(selfInput.cursor).toBe(LINE_ID_1);
    expect(contract.zHrSelfCommissionStatementList.safeParse(selfInput).success).toBe(true);

    // Result schema stays backward-compatible when hasMore/nextCursor are omitted and validates when present
    const selfResultBase = {
      employeeId: EMPLOYEE_ID_1,
      periodMonth: '2026-12',
      activePlan: makePlan(),
      summary: makeSummary(),
      items: [makeLine()],
    };
    expect(contract.zHrSelfCommissionStatementListResult.safeParse(selfResultBase).success).toBe(
      true,
    );
    expect(
      contract.zHrSelfCommissionStatementListResult.safeParse({
        ...selfResultBase,
        hasMore: true,
        nextCursor: LINE_ID_1,
      }).success,
    ).toBe(true);
    expect(
      contract.zHrSelfCommissionStatementListResult.safeParse({
        ...selfResultBase,
        hasMore: false,
        nextCursor: null,
      }).success,
    ).toBe(true);

    const approvalInput = buildCommissionApprovalListInput({
      legalEntityId: LEGAL_ENTITY_ID,
      periodMonth: '2026-12',
      employeeId: EMPLOYEE_ID_1,
      departmentId: DEPT_SALES_ID,
      status: 'draft',
      lineKind: 'clawback',
      limit: 900, // clamped to 500
    });
    expect(approvalInput.limit).toBe(500);
    expect(contract.zHrCommissionStatementList.safeParse(approvalInput).success).toBe(true);

    const approveWithNote = buildCommissionApproveInput(LINE_ID_1, '  Verified 131 receipt  ');
    expect(approveWithNote.ok).toBe(true);
    if (approveWithNote.ok) {
      expect(approveWithNote.payload).toEqual({
        lineId: LINE_ID_1,
        decisionNote: 'Verified 131 receipt',
      });
      expect(contract.zHrCommissionStatementApprove.safeParse(approveWithNote.payload).success).toBe(
        true,
      );
    }

    const approveBlankNote = buildCommissionApproveInput(LINE_ID_1, '   ');
    expect(approveBlankNote.ok).toBe(true);
    if (approveBlankNote.ok) {
      expect(approveBlankNote.payload).toEqual({ lineId: LINE_ID_1 });
      expect(
        contract.zHrCommissionStatementApprove.safeParse(approveBlankNote.payload).success,
      ).toBe(true);
    }

    const rejectValid = buildCommissionRejectInput(LINE_ID_1, 'Duplicate order split');
    expect(rejectValid.ok).toBe(true);
    if (rejectValid.ok) {
      expect(contract.zHrCommissionStatementReject.safeParse(rejectValid.payload).success).toBe(
        true,
      );
    }

    const briefInput = buildCommissionBriefInput({
      legalEntityId: LEGAL_ENTITY_ID,
      periodMonth: '2026-12',
      departmentId: DEPT_SALES_ID,
      lang: 'vi',
    });
    expect(contract.zHrCommissionBriefAsk.safeParse(briefInput).success).toBe(true);
  });

  it('rejects empty lineId or empty reject decisionNote before invoking the server', () => {
    expect(buildCommissionApproveInput('   ')).toEqual({ ok: false, reason: 'not-found' });
    expect(buildCommissionRejectInput('', 'Valid reason')).toEqual({
      ok: false,
      reason: 'not-found',
    });
    expect(buildCommissionRejectInput(LINE_ID_1, '   ')).toEqual({
      ok: false,
      reason: 'reject-note-required',
    });
    expect(buildCommissionRejectInput(LINE_ID_1, null)).toEqual({
      ok: false,
      reason: 'reject-note-required',
    });

    const longNote = 'x'.repeat(HR_COMMISSION_DECISION_NOTE_MAX + 50);
    const trimmed = buildCommissionRejectInput(LINE_ID_1, longNote);
    expect(trimmed.ok).toBe(true);
    if (trimmed.ok) {
      expect(trimmed.payload.decisionNote.length).toBe(HR_COMMISSION_DECISION_NOTE_MAX);
    }
  });
});

describe('BigInt decimal-string math, self-service visibility, and tier helpers', () => {
  it('parses signed VND strings and milli-percent splits accurately without JS float math', () => {
    expect(parseSignedMoneyToMinorUnits('6000000')).toBe(600_000_000n);
    expect(parseSignedMoneyToMinorUnits('-1250000.50')).toBe(-125_000_050n);
    expect(parseSignedMoneyToMinorUnits('9999999999999999.99')).toBe(999_999_999_999_999_999n);
    expect(parseSignedMoneyToMinorUnits('invalid')).toBeNull();

    expect(parsePctToMilliUnits('100')).toBe(100_000n);
    expect(parsePctToMilliUnits('33.333')).toBe(33_333n);
    expect(parsePctToMilliUnits('66.668')).toBe(66_668n);
    expect(
      (parsePctToMilliUnits('33.333') ?? 0n) + (parsePctToMilliUnits('66.668') ?? 0n) > 100_000n,
    ).toBe(true);

    expect(isNonZeroMoney('0')).toBe(false);
    expect(isNonZeroMoney('0.00')).toBe(false);
    expect(isNonZeroMoney('-150000')).toBe(true);
    expect(isNegativeMoney('-150000')).toBe(true);
    expect(isNegativeMoney('150000')).toBe(false);

    expect(formatCommissionMoney('6000000', 'vi')).toBe('6.000.000 ₫');
    expect(formatCommissionMoney('-1500000', 'en')).toBe('-1,500,000 ₫');
    expect(formatCommissionPercent('12.5', 'vi')).toBe('12,5');
    expect(formatCommissionPercent('12.5', 'en')).toBe('12.5');

    expect(
      isProgressiveCommissionTier({ minVnd: '0', maxVnd: '100000000', ratePct: '3' }),
    ).toBe(true);
    expect(
      isProgressiveCommissionTier({
        minAttainmentPct: '80',
        maxAttainmentPct: '100',
        ratePct: '4',
      }),
    ).toBe(false);
  });

  it('auto-hides self-service commission section for non-sales staff with no active plan and no lines', () => {
    const nonSales: HrSelfCommissionStatementListResult = {
      employeeId: EMPLOYEE_ID_1,
      periodMonth: '2026-12',
      activePlan: null,
      summary: makeSummary({ draftCount: 0, grossCommissionVnd: '0', payableCommissionVnd: '0', rawNetVnd: '0' }),
      items: [],
    };
    expect(shouldShowSelfCommissionSection(null)).toBe(false);
    expect(shouldShowSelfCommissionSection(nonSales)).toBe(false);
    expect(shouldShowSelfCommissionSection({ ...nonSales, activePlan: makePlan() })).toBe(true);
    expect(shouldShowSelfCommissionSection({ ...nonSales, items: [makeLine()] })).toBe(true);
  });
});

describe('Anti-self-approval UI guardrails and error classification', () => {
  it('enforces four-eyes separation for L1 managers and sole-owner advisory for owners/admins', () => {
    const ownLine = makeLine({ employeeId: EMPLOYEE_ID_1, createdBy: USER_OTHER_ID });
    const selfCreatedLine = makeLine({ employeeId: EMPLOYEE_ID_2, createdBy: USER_MANAGER_ID });
    const subordinateLine = makeLine({ employeeId: EMPLOYEE_ID_2, createdBy: USER_OTHER_ID });
    const approvedLine = makeLine({ status: 'approved' });

    // L1 manager cannot approve or reject own line (prevents self-rejecting own clawback)
    expect(
      resolveCommissionLinePermissions(ownLine, {
        role: 'member',
        userId: USER_MANAGER_ID,
        selfEmployeeId: EMPLOYEE_ID_1,
      }),
    ).toEqual({
      canApprove: false,
      canReject: false,
      isSelfOwnLine: true,
      isSelfCreated: false,
      isSelfBlocked: true,
      isSoleOwnerSelfAdvisory: false,
    });

    // L1 manager cannot approve a line they created themselves, but may reject a subordinate draft
    expect(
      resolveCommissionLinePermissions(selfCreatedLine, {
        role: 'member',
        userId: USER_MANAGER_ID,
        selfEmployeeId: EMPLOYEE_ID_1,
      }),
    ).toEqual({
      canApprove: false,
      canReject: true,
      isSelfOwnLine: false,
      isSelfCreated: true,
      isSelfBlocked: true,
      isSoleOwnerSelfAdvisory: false,
    });

    // L1 manager can approve and reject a subordinate line created by someone else
    expect(
      resolveCommissionLinePermissions(subordinateLine, {
        role: 'member',
        userId: USER_MANAGER_ID,
        selfEmployeeId: EMPLOYEE_ID_1,
      }),
    ).toEqual({
      canApprove: true,
      canReject: true,
      isSelfOwnLine: false,
      isSelfCreated: false,
      isSelfBlocked: false,
      isSoleOwnerSelfAdvisory: false,
    });

    // Owner sees advisory on own/self-created line (server decides sole-owner fallback vs 403)
    expect(
      resolveCommissionLinePermissions(ownLine, {
        role: 'owner',
        userId: USER_OWNER_ID,
        selfEmployeeId: EMPLOYEE_ID_1,
      }),
    ).toEqual({
      canApprove: true,
      canReject: true,
      isSelfOwnLine: true,
      isSelfCreated: false,
      isSelfBlocked: false,
      isSoleOwnerSelfAdvisory: true,
    });

    // Non-draft lines and viewers are never actionable
    expect(
      resolveCommissionLinePermissions(approvedLine, {
        role: 'owner',
        userId: USER_OWNER_ID,
        selfEmployeeId: null,
      }).canApprove,
    ).toBe(false);
    expect(
      resolveCommissionLinePermissions(subordinateLine, {
        role: 'viewer',
        userId: USER_OWNER_ID,
        selfEmployeeId: null,
      }).canApprove,
    ).toBe(false);

    expect(canOwnerManageCommissionQueue('owner')).toBe(true);
    expect(canOwnerManageCommissionQueue('admin')).toBe(true);
    expect(canOwnerManageCommissionQueue('member')).toBe(false);
    expect(canOwnerManageCommissionQueue('viewer')).toBe(false);
  });

  it('classifies Stage 39C server errors cleanly into user-facing message keys', () => {
    const cases: Array<[unknown, ReturnType<typeof classifyCommissionError>['reason']]> = [
      [{ code: 'HR_SELF_APPROVAL_BLOCKED', status: 403 }, 'self-approval-blocked'],
      [{ code: 'HR_COMMISSION_DEPARTMENT_FORBIDDEN', status: 403 }, 'department-forbidden'],
      [{ code: 'HR_COMMISSION_LINE_NOT_FOUND', status: 404 }, 'not-found'],
      [{ code: 'HR_COMMISSION_PLAN_NOT_FOUND', status: 404 }, 'not-found'],
      [{ code: 'HR_COMMISSION_INVALID_STATE', status: 409 }, 'invalid-state'],
      [
        {
          code: 'HR_COMMISSION_INVALID_STATE',
          status: 409,
          message: 'Không thể từ chối hoặc hủy dòng hoa hồng cũ hơn khi đã có dòng mới hơn',
        },
        'later-line-exists',
      ],
      [{ code: 'HR_COMMISSION_LATER_LINE_EXISTS', status: 409 }, 'later-line-exists'],
      [{ code: 'HR_RUN_NOT_DRAFT', status: 409 }, 'payroll-run-frozen'],
      [{ code: 'HR_COMMISSION_EMPLOYEE_INACTIVE', status: 409 }, 'employee-ended'],
      [{ code: 'HR_EMPLOYEE_ERASED', status: 409 }, 'employee-ended'],
      [{ code: 'HR_SELF_NOT_LINKED', status: 403 }, 'not-linked'],
      [{ code: 'RATE_LIMITED', status: 429 }, 'rate-limited'],
      [{ code: 'VALIDATION', status: 422 }, 'validation'],
      [{ code: 'MODULE_DISABLED', status: 404 }, 'module-disabled'],
    ];
    const tVi = createTranslator('vi');
    for (const [err, expected] of cases) {
      const classified = classifyCommissionError(err);
      expect(classified.reason).toBe(expected);
      expect(tVi(commissionFailureMessageKey(expected)).length).toBeGreaterThan(0);
    }
    expect(tVi(commissionFailureMessageKey('reject-note-required')).length).toBeGreaterThan(0);
  });
});

describe('Typed RPC actions, offline guards, and salary isolation', () => {
  it('calls exact Stage 39C RPCs, enforces reject note, and forwards MFA/auth kernel errors', async () => {
    const selfList = vi.fn(async () => ({
      employeeId: EMPLOYEE_ID_1,
      periodMonth: '2026-12',
      activePlan: makePlan(),
      summary: makeSummary(),
      items: [makeLine()],
    }));
    const approvalList = vi.fn(async () => ({
      legalEntityId: LEGAL_ENTITY_ID,
      periodMonth: '2026-12',
      summary: makeSummary(),
      items: [makeLine()],
    }));
    const approve = vi.fn(async () => ({
      lineId: LINE_ID_1,
      periodMonth: '2026-12',
      employeeId: EMPLOYEE_ID_1,
      lineKind: 'commission',
      status: 'approved',
      commissionAmountVnd: '6000000',
      effectiveRatePct: '5',
    }));
    const reject = vi.fn(async () => ({
      lineId: LINE_ID_1,
      periodMonth: '2026-12',
      employeeId: EMPLOYEE_ID_1,
      lineKind: 'commission',
      status: 'rejected',
      commissionAmountVnd: '6000000',
      effectiveRatePct: '5',
    }));
    const brief = vi.fn(async () =>
      buildDeterministicCommissionBrief({
        legalEntityId: LEGAL_ENTITY_ID,
        periodMonth: '2026-12',
        scope: 'org',
        items: [makeLine()],
        summary: makeSummary(),
        locale: 'vi',
        reason: 'ok',
      }),
    );
    const client = makeMockClient({ selfList, approvalList, approve, reject, brief });

    // Offline blocks all calls with 0 RPCs
    expect((await loadHrSelfCommissionStatement({ client, isOffline: true })).ok).toBe(false);
    expect((await loadHrCommissionStatementsForApproval({ client, isOffline: true })).ok).toBe(false);
    expect((await approveHrCommissionStatementLine({ client, isOffline: true }, LINE_ID_1)).ok).toBe(
      false,
    );
    expect(
      (await rejectHrCommissionStatementLine({ client, isOffline: true }, LINE_ID_1, 'Reason')).ok,
    ).toBe(false);
    expect(
      (await requestHrCommissionBrief({ client, isOffline: true }, { lang: 'vi' })).ok,
    ).toBe(false);
    expect(selfList).not.toHaveBeenCalled();
    expect(approvalList).not.toHaveBeenCalled();

    // Reject requires non-empty trimmed note
    const emptyReject = await rejectHrCommissionStatementLine({ client }, LINE_ID_1, '   ');
    expect(emptyReject).toEqual({ ok: false, reason: 'reject-note-required' });
    expect(reject).not.toHaveBeenCalled();

    // Live calls succeed with exact input shapes (including cursor + status pagination)
    expect(
      (
        await loadHrSelfCommissionStatement(
          { client },
          { periodMonth: '2026-12', status: 'approved', cursor: LINE_ID_1, limit: 100 },
        )
      ).ok,
    ).toBe(true);
    expect(selfList).toHaveBeenCalledWith({
      periodMonth: '2026-12',
      status: 'approved',
      cursor: LINE_ID_1,
      limit: 100,
    });
    expect(
      (
        await loadHrCommissionStatementsForApproval(
          { client },
          { periodMonth: '2026-12', departmentId: DEPT_SALES_ID, lineKind: 'clawback' },
        )
      ).ok,
    ).toBe(true);
    expect(
      (await approveHrCommissionStatementLine({ client }, LINE_ID_1, 'Checked receipt')).ok,
    ).toBe(true);
    expect(
      (await rejectHrCommissionStatementLine({ client }, LINE_ID_1, 'Customer refunded')).ok,
    ).toBe(true);
    expect(
      (await requestHrCommissionBrief({ client }, { periodMonth: '2026-12', lang: 'en' })).ok,
    ).toBe(true);

    expect(approve).toHaveBeenCalledWith({ lineId: LINE_ID_1, decisionNote: 'Checked receipt' });
    expect(reject).toHaveBeenCalledWith({ lineId: LINE_ID_1, decisionNote: 'Customer refunded' });

    // Kernel auth error triggers onKernelError callback
    const onKernelError = vi.fn();
    const authErr = Object.assign(new Error('Unauthorized'), { status: 401, code: 'UNAUTHORIZED' });
    const failingClient = makeMockClient({
      approve: vi.fn(async () => {
        throw authErr;
      }),
    });
    const failed = await approveHrCommissionStatementLine(
      { client: failingClient, onKernelError },
      LINE_ID_1,
    );
    expect(failed.ok).toBe(false);
    if (!failed.ok) {
      expect(failed.reason).toBe('auth');
    }
    expect(onKernelError).toHaveBeenCalledWith(authErr);
  });

  it('maintains strict salary isolation with zero salary, payslip, or payroll-employment queries', () => {
    const commissionFiles = [
      'src/screens/hr/commission-model.ts',
      'src/screens/hr/commission-actions.ts',
      'src/screens/hr/HrSelfCommissionSection.tsx',
      'src/screens/hr/HrCommissionApprovalSection.tsx',
    ];
    for (const rel of commissionFiles) {
      const code = readFileSync(join(MOBILE_ROOT, rel), 'utf8')
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .split('\n')
        .filter((line) => !line.trim().startsWith('//'))
        .join('\n');
      expect(code, rel).not.toMatch(
        /payslip|payroll_employment|baseSalary|grossSalary|netSalary|bhxh|pitAmount|branchPayrollCost/i,
      );
    }
  });
});

describe('Deterministic Ly risk checks (0 AI cost) and AI-off fallback brief', () => {
  it('flags unpaid orders, pending clawbacks, cancelled orders without clawback, and >100% splits', () => {
    const items: HrCommissionStatementLineView[] = [
      // Unpaid commission + split 60% on ORDER_ID_1
      makeLine({
        id: LINE_ID_1,
        sourceOrderId: ORDER_ID_1,
        settlementState: 'unpaid',
        splitPct: '60',
        status: 'draft',
      }),
      // Paid commission + split 40.001% on ORDER_ID_1 -> total 100.001% (> 100%)
      makeLine({
        id: LINE_ID_2,
        employeeId: EMPLOYEE_ID_2,
        sourceOrderId: ORDER_ID_1,
        settlementState: 'paid',
        splitPct: '40.001',
        status: 'approved',
      }),
      // Cancelled commission without a clawback on ORDER_ID_2
      makeLine({
        id: LINE_ID_3,
        sourceOrderId: ORDER_ID_2,
        settlementState: 'cancelled',
        splitPct: '100',
        status: 'approved',
      }),
      // Draft clawback pending review
      makeLine({
        id: '00000000-0000-4000-8000-000000039c04',
        lineKind: 'clawback',
        sourceOrderId: ORDER_ID_1,
        settlementState: 'cancelled',
        clawbackOfLineId: LINE_ID_1,
        commissionAmountVnd: '-2000000',
        status: 'draft',
      }),
    ];

    const checks = buildDeterministicCommissionChecks(items);
    expect(checks).toHaveLength(3);
    expect(checks.every((c) => c.llmCost === 0)).toBe(true);

    const unpaid = checks.find((c) => c.code === 'unpaid_order_commission_risk');
    expect(unpaid?.count).toBe(1);
    expect(unpaid?.severity).toBe('warn');

    // 1 draft clawback + 1 cancelled without clawback + 1 over-split order = 3
    const clawbackOrSplit = checks.find((c) => c.code === 'duplicate_or_cancelled_order_clawback');
    expect(clawbackOrSplit?.count).toBe(3);
    expect(clawbackOrSplit?.severity).toBe('warn');

    const spike = checks.find((c) => c.code === 'commission_pool_margin_spike');
    expect(spike?.count).toBe(0);
    expect(spike?.severity).toBe('info');

    // 100% AI-off deterministic fallback brief includes Art. 102 carryover highlight when applied
    const brief = buildDeterministicCommissionBrief({
      legalEntityId: LEGAL_ENTITY_ID,
      periodMonth: '2026-12',
      scope: 'org',
      items,
      summary: makeSummary({
        draftCount: 2,
        approvedCount: 2,
        unsyncedApprovedCount: 2,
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

    expect(brief.tainted).toBe(true);
    expect(brief.humanApprovalRequired).toBe(true);
    expect(brief.ai).toEqual({ ok: false, reason: 'off' });
    expect(brief.highlights.some((h) => h.includes('Điều 102'))).toBe(true);
    expect(brief.nextActions.length).toBeGreaterThanOrEqual(2);
  });
});

describe('5-trigger cache purge registration and runtime behavior', () => {
  it('cancels and removes both self-commission and commission-approvals caches across all 5 triggers', () => {
    expect(HR_SELF_COMMISSION_QUERY_PREFIX).toEqual(['hr', 'self-commission']);
    expect(HR_COMMISSION_APPROVAL_QUERY_PREFIX).toEqual(['hr', 'commission-approvals']);
    expect(COMMISSION_CACHE_PURGE_TRIGGERS).toEqual([
      'tab-leave',
      'app-background',
      'org-switch',
      'session-revoked',
      'not-linked',
    ]);

    const qc = new QueryClient();
    const cancelSpy = vi.spyOn(qc, 'cancelQueries');
    const selfKey = hrSelfCommissionQueryKey('https://ludy.vn', 'acme', USER_MANAGER_ID, '2026-12');
    const approvalKey = hrCommissionApprovalQueryKey(
      'https://ludy.vn',
      'acme',
      USER_MANAGER_ID,
      'manager',
      '2026-12',
      'draft',
      'all',
      DEPT_SALES_ID,
    );

    expect(hrSelfCommissionScopeKey('https://ludy.vn', 'acme')).toEqual([
      'hr',
      'self-commission',
      'https://ludy.vn',
      'acme',
    ]);
    expect(hrCommissionApprovalScopeKey('https://ludy.vn', 'acme')).toEqual([
      'hr',
      'commission-approvals',
      'https://ludy.vn',
      'acme',
    ]);

    for (const trigger of COMMISSION_CACHE_PURGE_TRIGGERS) {
      qc.setQueryData(selfKey, { items: [makeLine()] });
      qc.setQueryData(approvalKey, { items: [makeLine()] });

      purgeCommissionQueriesForTrigger(qc, trigger);

      expect(qc.getQueryData(selfKey), `self purged on ${trigger}`).toBeUndefined();
      if (trigger === 'not-linked') {
        expect(qc.getQueryData(approvalKey), 'approval preserved by default on not-linked').toBeDefined();
        purgeCommissionApprovalQueries(qc);
        expect(qc.getQueryData(approvalKey)).toBeUndefined();
      } else {
        expect(qc.getQueryData(approvalKey), `approval purged on ${trigger}`).toBeUndefined();
      }
    }

    qc.setQueryData(selfKey, { items: [makeLine()] });
    purgeSelfCommissionQueries(qc);
    expect(qc.getQueryData(selfKey)).toBeUndefined();
    expect(cancelSpy).toHaveBeenCalled();
  });

  it('wires both commission purge prefixes into HrWorkspaceScreen and mounted host views', () => {
    const workspaceSrc = readFileSync(
      join(MOBILE_ROOT, 'src', 'screens', 'hr', 'HrWorkspaceScreen.tsx'),
      'utf8',
    );
    expect(workspaceSrc).toContain('purgeSelfCommissionQueries(qc)');
    expect(workspaceSrc).toContain('purgeCommissionApprovalQueries(qc)');
    expect(workspaceSrc).toContain('HR_SELF_COMMISSION_QUERY_PREFIX');
    expect(workspaceSrc).toContain('HR_COMMISSION_APPROVAL_QUERY_PREFIX');
    expect(workspaceSrc).toContain('hrSelfCommissionScopeKey(serverUrl, orgSlug)');
    expect(workspaceSrc).toContain('hrCommissionApprovalScopeKey(serverUrl, orgSlug)');

    const selfGrowthSrc = readFileSync(
      join(MOBILE_ROOT, 'src', 'screens', 'hr', 'HrSelfGrowthView.tsx'),
      'utf8',
    );
    expect(selfGrowthSrc).toContain('HrSelfCommissionSection');
    expect(selfGrowthSrc).toContain('purgeSelfCommissionQueries(qc)');

    const teamSrc = readFileSync(
      join(MOBILE_ROOT, 'src', 'screens', 'hr', 'HrTeamConsoleView.tsx'),
      'utf8',
    );
    expect(teamSrc).toContain('HrCommissionApprovalSection');
    expect(teamSrc).toContain('purgeCommissionApprovalQueries(qc)');

    const opsSrc = readFileSync(
      join(MOBILE_ROOT, 'src', 'screens', 'hr', 'HrOpsCommandView.tsx'),
      'utf8',
    );
    expect(opsSrc).toContain('HrCommissionApprovalSection');
    expect(opsSrc).toContain('purgeCommissionApprovalQueries(qc)');
  });
});

describe('Touch targets (minHeight: 48), ops-pulse watch parity, i18n, and hygiene guardrails', () => {
  it('ensures shared interactive primitives enforce minHeight: 48 and commission screens use them exclusively', () => {
    const partsSrc = readFileSync(join(MOBILE_ROOT, 'src', 'ui', 'parts.tsx'), 'utf8');
    const themeSrc = readFileSync(join(MOBILE_ROOT, 'src', 'ui', 'theme.ts'), 'utf8');
    expect(partsSrc).toContain('minHeight: 48');
    expect(themeSrc).toContain('minHeight: 48');

    for (const rel of [
      'src/screens/hr/HrSelfCommissionSection.tsx',
      'src/screens/hr/HrCommissionApprovalSection.tsx',
    ]) {
      const src = readFileSync(join(MOBILE_ROOT, rel), 'utf8');
      expect(src, `${rel} should use minHeight:48 button/chip primitives, not raw Pressable`).not.toMatch(
        /<Pressable|<TouchableOpacity|<TouchableHighlight/,
      );
    }
  });

  it('maintains exact vi/en key and placeholder parity, ops-pulse watch keys, and zero #1210 violations', () => {
    const viKeys = Object.keys(HR_COMMISSION_MESSAGES.vi).sort();
    const enKeys = Object.keys(HR_COMMISSION_MESSAGES.en).sort();
    expect(enKeys).toEqual(viKeys);

    const tVi = createTranslator('vi');
    const tEn = createTranslator('en');

    // Verify S39C-2 ops-pulse watch keys remain mapped cleanly
    expect(tVi(actionFeedItemTitleKey('commission-pending-approval')).length).toBeGreaterThan(0);
    expect(tEn(actionFeedItemTitleKey('commission-clawback-review')).length).toBeGreaterThan(0);
    expect(
      tVi(actionFeedBriefMessageKey('commissionPendingApproval'), { count: '3' }),
    ).toContain('3');
    expect(
      tEn(actionFeedBriefMessageKey('commissionClawbackReview'), { count: '2' }),
    ).toContain('2');

    // Verify all label/tone mappers resolve cleanly
    for (const preset of ['flat_rate', 'progressive_tiers', 'quota_attainment'] as const) {
      expect(tVi(commissionPresetMessageKey(preset)).length).toBeGreaterThan(0);
    }
    for (const rec of ['collected_131', 'confirmed_order', 'manual_batch'] as const) {
      expect(tVi(commissionRecognitionMessageKey(rec)).length).toBeGreaterThan(0);
    }
    for (const rev of ['subtotal_ex_vat', 'total_incl_vat'] as const) {
      expect(tVi(commissionRevenueBasisMessageKey(rev)).length).toBeGreaterThan(0);
    }
    for (const kind of ['commission', 'clawback', 'adjustment'] as const) {
      expect(tVi(commissionLineKindMessageKey(kind)).length).toBeGreaterThan(0);
      expect(commissionLineKindBadgeTone(kind)).toBeTruthy();
    }
    for (const source of ['crm_sales_order', 'manual_batch'] as const) {
      expect(tVi(commissionSourceKindMessageKey(source)).length).toBeGreaterThan(0);
    }
    for (const st of [
      'paid',
      'partly_paid',
      'unpaid',
      'overdue',
      'not_invoiced',
      'confirmed_order',
      'cancelled',
      'manual',
    ] as const) {
      expect(tVi(commissionSettlementMessageKey(st)).length).toBeGreaterThan(0);
      expect(commissionSettlementBadgeTone(st)).toBeTruthy();
    }
    for (const status of ['draft', 'approved', 'rejected', 'cancelled'] as const) {
      expect(tVi(commissionStatusMessageKey(status)).length).toBeGreaterThan(0);
      expect(commissionStatusBadgeTone(status)).toBeTruthy();
    }
    for (const code of [
      'unpaid_order_commission_risk',
      'duplicate_or_cancelled_order_clawback',
      'commission_pool_margin_spike',
    ] as const) {
      expect(tVi(commissionCheckCodeMessageKey(code), { count: '1' })).toContain('1');
    }
    for (const reason of [
      'ok',
      'off',
      'budget',
      'rate_limited',
      'refused',
      'unavailable',
    ] as const) {
      expect(tEn(commissionBriefAiReasonMessageKey(reason)).length).toBeGreaterThan(0);
    }

    for (const [key, viVal] of Object.entries(HR_COMMISSION_MESSAGES.vi)) {
      const enVal = HR_COMMISSION_MESSAGES.en[key as keyof typeof HR_COMMISSION_MESSAGES.en];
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

    const i18nSrc = readFileSync(join(MOBILE_ROOT, 'src', 'i18n.ts'), 'utf8');
    expect(i18nSrc).toContain('...HR_COMMISSION_MESSAGES.vi');
    expect(i18nSrc).toContain('...HR_COMMISSION_MESSAGES.en');
  });

  it('passes static hygiene, SPDX header, Vy-only #1210 compliance, and zero-prohibited-imports checks', () => {
    const newAndTouchedFiles = [
      'src/screens/hr/i18n-commission.ts',
      'src/screens/hr/commission-model.ts',
      'src/screens/hr/commission-actions.ts',
      'src/screens/hr/HrSelfCommissionSection.tsx',
      'src/screens/hr/HrCommissionApprovalSection.tsx',
      'src/screens/hr/HrSelfGrowthView.tsx',
      'src/screens/hr/HrTeamConsoleView.tsx',
      'src/screens/hr/HrOpsCommandView.tsx',
      'src/screens/hr/HrWorkspaceScreen.tsx',
    ];

    for (const rel of newAndTouchedFiles) {
      const content = readFileSync(join(MOBILE_ROOT, rel), 'utf8');
      const firstLine = content.split('\n', 1)[0] ?? '';
      const codeOnly = content
        .split('\n')
        .filter((line) => !line.trim().startsWith('//'))
        .join('\n');

      expect(firstLine, rel).toBe('// SPDX-License-Identifier: AGPL-3.0-only');
      expect(content, rel).not.toMatch(/[\u2014\u2013]/);
      expect(content, rel).not.toMatch(/assistant|trợ lý|chatbot|Hỏi Ly|Ask Ly/i);
      expect(content, rel).not.toMatch(/\bconsole\.(log|info|debug|warn|error|trace)\b/);
      expect(content, rel).not.toMatch(
        /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i,
      );
      expect(codeOnly, rel).not.toMatch(/\bBuffer\b/);
      expect(codeOnly, rel).not.toMatch(/@ludy\/kernel-contract|@ludy\/l10n-vn/);
      expect(codeOnly, rel).not.toMatch(
        /AsyncStorage|async-storage|localStorage|sessionStorage|expo-secure-store|expo-file-system|WebView|Linking\.openURL/,
      );
      expect(codeOnly, rel).not.toMatch(
        /ListEmptyComponent=\{null\}|ListFooterComponent=\{null\}|ListHeaderComponent=\{null\}/,
      );
    }
  });
});

describe('Stage 39C review follow-ups (#11090): ops-pulse refreshSignal, >100 pagination, and mid-session 403 cleanup', () => {
  it('computes keyset pagination cursors, deduplicates flattened pages, and isolates load-more errors', () => {
    expect(HR_SELF_COMMISSION_PAGE_SIZE).toBe(100);

    const page1: HrSelfCommissionStatementListResult = {
      employeeId: EMPLOYEE_ID_1,
      periodMonth: '2026-12',
      activePlan: makePlan(),
      summary: makeSummary({ draftCount: 60, approvedCount: 55, rejectedCount: 5, cancelledCount: 0 }),
      items: [makeLine({ id: LINE_ID_1 }), makeLine({ id: LINE_ID_2 })],
      hasMore: true,
      nextCursor: LINE_ID_2,
    };
    const page2: HrSelfCommissionStatementListResult = {
      employeeId: EMPLOYEE_ID_1,
      periodMonth: '2026-12',
      activePlan: makePlan(),
      summary: makeSummary({ draftCount: 60, approvedCount: 55, rejectedCount: 5, cancelledCount: 0 }),
      // Duplicate LINE_ID_2 across pages must be deduplicated cleanly while preserving order
      items: [makeLine({ id: LINE_ID_2 }), makeLine({ id: LINE_ID_3 })],
      hasMore: false,
      nextCursor: null,
    };

    expect(nextSelfCommissionPageCursor(page1)).toBe(LINE_ID_2);
    expect(nextSelfCommissionPageCursor(page2)).toBeUndefined();
    expect(
      nextSelfCommissionPageCursor({ ...page1, hasMore: true, nextCursor: '   ' }),
    ).toBeUndefined();
    expect(
      nextSelfCommissionPageCursor({ ...page1, items: [], hasMore: true, nextCursor: LINE_ID_1 }),
    ).toBeUndefined();
    expect(nextSelfCommissionPageCursor(null)).toBeUndefined();

    const flattened = flattenSelfCommissionPages([page1, null, page2]);
    expect(flattened.map((row) => row.id)).toEqual([LINE_ID_1, LINE_ID_2, LINE_ID_3]);
    expect(flattenSelfCommissionPages(undefined)).toEqual([]);

    expect(countSelfCommissionTotalLines(page1.summary)).toBe(120);
    expect(countSelfCommissionTotalLines(null)).toBe(0);

    expect(
      shouldShowSelfCommissionListErrorBanner({
        queryErrorReason: 'refused',
        isFetchNextPageError: true,
      }),
    ).toBe(false);
    expect(
      shouldShowSelfCommissionListErrorBanner({
        queryErrorReason: 'refused',
        isFetchNextPageError: false,
      }),
    ).toBe(true);
    expect(
      shouldShowSelfCommissionListErrorBanner({
        queryErrorReason: 'kernel-step-up',
        isFetchNextPageError: false,
      }),
    ).toBe(false);
  });

  it('clears cached approval data on mid-session 403 refetch and surfaces 403 directly from Ly brief', () => {
    const cachedSnapshot = {
      legalEntityId: LEGAL_ENTITY_ID,
      periodMonth: '2026-12',
      summary: makeSummary(),
      items: [makeLine()],
    };
    expect(
      resolveCommissionApprovalVisibleData({ isError: false, data: cachedSnapshot }),
    ).toEqual(cachedSnapshot);
    expect(
      resolveCommissionApprovalVisibleData({ isError: true, data: cachedSnapshot }),
    ).toBeNull();
    expect(
      resolveCommissionApprovalVisibleData({ isError: false, data: undefined }),
    ).toBeNull();

    expect(resolveCommissionBriefFailureAction('forbidden')).toBe('access-denied');
    expect(resolveCommissionBriefFailureAction('department-forbidden')).toBe('access-denied');
    expect(resolveCommissionBriefFailureAction('kernel-step-up')).toBe('mfa-step-up');
    expect(resolveCommissionBriefFailureAction('auth')).toBe('revoke-scope');
    expect(resolveCommissionBriefFailureAction('module-disabled')).toBe('revoke-scope');
    expect(resolveCommissionBriefFailureAction('rate-limited')).toBe('deterministic-fallback');
    expect(resolveCommissionBriefFailureAction('refused')).toBe('deterministic-fallback');
  });

  it('wires Ops Pulse pull-to-refresh signal to embedded approval cards, self pagination, and 403 cleanup', () => {
    const opsCommandSrc = readFileSync(
      join(MOBILE_ROOT, 'src', 'screens', 'hr', 'HrOpsCommandView.tsx'),
      'utf8',
    );
    expect(opsCommandSrc).toContain('pulseRefreshSignal');
    expect(opsCommandSrc).toContain('handlePulseRefresh');
    expect(opsCommandSrc).toMatch(
      /<HrStaffExpenseApprovalSection(?:(?!\/>)[\s\S])*refreshSignal=\{pulseRefreshSignal\}/,
    );
    expect(opsCommandSrc).toMatch(
      /<HrCommissionApprovalSection(?:(?!\/>)[\s\S])*refreshSignal=\{pulseRefreshSignal\}/,
    );
    expect(opsCommandSrc).toContain("onRefresh: activePill === 'pulse' ? handlePulseRefresh : undefined");

    const opsPulseSrc = readFileSync(
      join(MOBILE_ROOT, 'src', 'screens', 'hr', 'HrOpsPulseSection.tsx'),
      'utf8',
    );
    expect(opsPulseSrc).toContain('onRefresh?: () => void');
    expect(opsPulseSrc).toContain('onRefresh?.()');

    const selfCommissionSrc = readFileSync(
      join(MOBILE_ROOT, 'src', 'screens', 'hr', 'HrSelfCommissionSection.tsx'),
      'utf8',
    );
    expect(selfCommissionSrc).toContain('useInfiniteQuery');
    expect(selfCommissionSrc).toContain('nextSelfCommissionPageCursor');
    expect(selfCommissionSrc).toContain('flattenSelfCommissionPages');
    expect(selfCommissionSrc).toContain('loadMoreInFlightRef');
    expect(selfCommissionSrc).toContain('SELF_STATUS_FILTERS');
    expect(selfCommissionSrc).toContain('ChoiceChip');
    expect(selfCommissionSrc).toContain('gcTime: 0');

    const approvalSrc = readFileSync(
      join(MOBILE_ROOT, 'src', 'screens', 'hr', 'HrCommissionApprovalSection.tsx'),
      'utf8',
    );
    expect(approvalSrc).toContain('resolveCommissionApprovalVisibleData(listQuery)');
    expect(approvalSrc).toContain('resolveCommissionBriefFailureAction(outcome.reason)');
    expect(approvalSrc).toContain("failureAction === 'access-denied'");
  });
});
