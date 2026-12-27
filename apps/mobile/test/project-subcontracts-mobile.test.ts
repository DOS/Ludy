// SPDX-License-Identifier: AGPL-3.0-only
// Unit and static-contract tests for Mobile Subcontractor Work Packages,
// Progress Acceptance Certificate Approval, and Click-Only @Vy Audit Advisor (issue #12505, Wave 41A S1).

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { MESSAGES } from '../src/i18n.ts';
import {
  SUBCONTRACTS_MESSAGES_EN,
  SUBCONTRACTS_MESSAGES_VI,
} from '../src/screens/teamwork/i18n-subcontracts.ts';
import {
  applyProjectSubcontractProposalOnServer,
  buildSubcontractProposalSignature,
  canAccessSubcontracts,
  canApproveSubcontractCert,
  canCreateCertForSubcontract,
  canDeleteSubcontractCert,
  canDeleteSubcontractPackage,
  canEditSubcontractCert,
  canLoadMoreSubcontracts,
  canMutateSubcontracts,
  canRejectSubcontractCert,
  classifySubcontractError,
  computeOverContractProjection,
  computeSubcontractBoqVariance,
  computeSubcontractCertPreview,
  computeSubcontractProgressBarPct,
  createDecideCertSnapshot,
  createProjectSubcontractCertOnServer,
  createProjectSubcontractOnServer,
  createSubcontractsActionLock,
  createSubcontractsRequestFence,
  decideProjectSubcontractCertOnServer,
  deleteProjectSubcontractCertOnServer,
  deleteProjectSubcontractOnServer,
  getProjectSubcontractOnServer,
  getProjectSubcontractSummaryOnServer,
  isLinkedBudgetLineArchived,
  isSubcontractBudgetLineArchivedError,
  isSubcontractOverContractError,
  isSubcontractRemainingNegative,
  isSubcontractStaleError,
  isValidLocalDateString,
  isValidSubcontractCode,
  listProjectSubcontractsOnServer,
  loadSubcontractBoqLinesOnServer,
  loadSubcontractSiteLogsOnServer,
  normalizeSubcontractMoneyInput,
  normalizeSubcontractRetentionPercent,
  resolveSubcontractProjectCurrency,
  runProjectSubcontractsAdvisorOnServer,
  sharedSubcontractsIdempotencyStore,
  shouldReinitDecideCertSnapshot,
  shouldRetainSubcontractIdempotencyKeyAfterError,
  subcontractAdvisorAiStateLabelKey,
  subcontractAdvisorFlagLabelKey,
  subcontractAdvisorProposalKindLabelKey,
  subcontractCertStatusLabelKey,
  subcontractStatusLabelKey,
  toSubcontractInputAmountString,
  updateProjectSubcontractCertOnServer,
  updateProjectSubcontractOnServer,
  type SubcontractAdvisorProposal,
  type SubcontractBudgetLineBrief,
  type SubcontractCertItem,
  type SubcontractItem,
  type SubcontractSummary,
  type SubcontractsClient,
} from '../src/screens/teamwork/subcontracts-model.ts';

function fakeCrypto(seed = 1) {
  let n = seed;
  return {
    randomBytes(len: number): Uint8Array {
      n += 1;
      const out = new Uint8Array(len);
      for (let i = 0; i < len; i += 1) {
        out[i] = (n * 37 + i * 19) & 0xff;
      }
      return out;
    },
  };
}

function makeKernelError(code: string, status = 409, message = code): Error & {
  code: string;
  status: number;
} {
  return Object.assign(new Error(message), { code, status });
}

function makeSubcontract(overrides: Partial<SubcontractItem> = {}): SubcontractItem {
  return {
    id: overrides.id ?? 'sub-1',
    projectId: overrides.projectId ?? 'proj-1',
    budgetLineId: overrides.budgetLineId === undefined ? 'boq-1' : overrides.budgetLineId,
    budgetLineCode: overrides.budgetLineCode === undefined ? 'MEP-01' : overrides.budgetLineCode,
    budgetLineName:
      overrides.budgetLineName === undefined ? 'He thong co dien' : overrides.budgetLineName,
    code: overrides.code ?? 'SC-01',
    vendorName: overrides.vendorName ?? 'Cong ty Co dien Minh Phat',
    vendorContact: overrides.vendorContact ?? '0901234567',
    title: overrides.title ?? 'Thi cong he thong MEP tang 1-5',
    scopeSummary: overrides.scopeSummary ?? 'Cap va lap dat ong dong, tu dien',
    contractAmount: overrides.contractAmount ?? '500000000.00',
    currency: overrides.currency ?? 'VND',
    retentionPercent: overrides.retentionPercent ?? '5.00',
    startDate: overrides.startDate === undefined ? '2026-04-01' : overrides.startDate,
    dueDate: overrides.dueDate === undefined ? '2026-08-31' : overrides.dueDate,
    status: overrides.status ?? 'active',
    cumulativeCertified: overrides.cumulativeCertified ?? '150000000.00',
    cumulativeRetentionHeld: overrides.cumulativeRetentionHeld ?? '7500000.00',
    cumulativeNetPayable: overrides.cumulativeNetPayable ?? '142500000.00',
    remainingBalance: overrides.remainingBalance ?? '350000000.00',
    certifiedPercent: overrides.certifiedPercent ?? '30.00',
    certCount: overrides.certCount ?? 2,
    approvedCertCount: overrides.approvedCertCount ?? 1,
    pendingCertCount: overrides.pendingCertCount ?? 1,
    createdBy: overrides.createdBy ?? 'user-1',
    createdByName: overrides.createdByName === undefined ? 'Nguyen Van A' : overrides.createdByName,
    createdAt: overrides.createdAt ?? '2026-04-01T08:00:00.000Z',
    updatedAt: overrides.updatedAt ?? '2026-04-05T10:00:00.000Z',
  };
}

function makeCert(overrides: Partial<SubcontractCertItem> = {}): SubcontractCertItem {
  return {
    id: overrides.id ?? 'cert-1',
    projectId: overrides.projectId ?? 'proj-1',
    subcontractId: overrides.subcontractId ?? 'sub-1',
    certNo: overrides.certNo ?? 2,
    periodFrom: overrides.periodFrom === undefined ? '2026-04-01' : overrides.periodFrom,
    periodTo: overrides.periodTo === undefined ? '2026-04-30' : overrides.periodTo,
    siteLogId: overrides.siteLogId === undefined ? 'log-1' : overrides.siteLogId,
    siteLogDate: overrides.siteLogDate === undefined ? '2026-04-28' : overrides.siteLogDate,
    siteLogTitle:
      overrides.siteLogTitle === undefined
        ? 'Nhat ky cong truong ngay 28/04'
        : overrides.siteLogTitle,
    siteLogPhotoCount: overrides.siteLogPhotoCount ?? 3,
    claimedAmount: overrides.claimedAmount ?? '100000000.00',
    certifiedAmount: overrides.certifiedAmount ?? '100000000.00',
    retentionHeld: overrides.retentionHeld ?? '5000000.00',
    netPayable: overrides.netPayable ?? '95000000.00',
    currency: overrides.currency ?? 'VND',
    workSummary: overrides.workSummary ?? 'Hoan thanh lap dat ong gio tang 2',
    inspectionNotes: overrides.inspectionNotes ?? '',
    status: overrides.status ?? 'submitted',
    approvedBy: overrides.approvedBy === undefined ? null : overrides.approvedBy,
    approvedByName: overrides.approvedByName === undefined ? null : overrides.approvedByName,
    approvedAt: overrides.approvedAt === undefined ? null : overrides.approvedAt,
    expenseId: overrides.expenseId === undefined ? null : overrides.expenseId,
    createdBy: overrides.createdBy ?? 'user-1',
    createdByName: overrides.createdByName === undefined ? 'Nguyen Van A' : overrides.createdByName,
    createdAt: overrides.createdAt ?? '2026-04-29T08:00:00.000Z',
    updatedAt: overrides.updatedAt ?? '2026-04-29T09:00:00.000Z',
  };
}

function makeSummary(overrides: Partial<SubcontractSummary> = {}): SubcontractSummary {
  return {
    projectId: overrides.projectId ?? 'proj-1',
    subcontractCount: overrides.subcontractCount ?? 1,
    activeCount: overrides.activeCount ?? 1,
    completedCount: overrides.completedCount ?? 0,
    totalContracted: overrides.totalContracted ?? '500000000.00',
    totalCertified: overrides.totalCertified ?? '150000000.00',
    totalRetentionHeld: overrides.totalRetentionHeld ?? '7500000.00',
    totalNetPayable: overrides.totalNetPayable ?? '142500000.00',
    totalRemaining: overrides.totalRemaining ?? '350000000.00',
    pendingCertCount: overrides.pendingCertCount ?? 1,
    currency: overrides.currency ?? 'VND',
  };
}

function makeBudgetLine(
  overrides: Partial<SubcontractBudgetLineBrief> = {},
): SubcontractBudgetLineBrief {
  return {
    id: overrides.id ?? 'boq-1',
    code: overrides.code ?? 'MEP-01',
    name: overrides.name ?? 'He thong co dien',
    category: overrides.category ?? 'subcontractor',
    revisedAmount: overrides.revisedAmount ?? '600000000.00',
    currency: overrides.currency ?? 'VND',
    status: overrides.status ?? 'active',
  };
}

function makeMockClient(): SubcontractsClient {
  return {
    projects: {
      subcontracts: {
        list: vi.fn(),
        get: vi.fn(),
        summary: vi.fn(),
        create: vi.fn(),
        update: vi.fn(),
        delete: vi.fn(),
        createCert: vi.fn(),
        updateCert: vi.fn(),
        decideCert: vi.fn(),
        deleteCert: vi.fn(),
        advisor: vi.fn(),
        applyProposal: vi.fn(),
      },
      budgetLines: {
        list: vi.fn(),
      },
      siteLogs: {
        list: vi.fn(),
      },
    },
  };
}

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const SRC_ROOT = join(THIS_DIR, '..', 'src');

describe('RBAC & manager-only gating (issue #12505)', () => {
  it('blocks non-managers from accessing or mutating subcontracts', () => {
    expect(canAccessSubcontracts(false)).toBe(false);
    expect(canAccessSubcontracts(true)).toBe(true);
    expect(canMutateSubcontracts(false, 'active')).toBe(false);
    expect(canMutateSubcontracts(true, 'active')).toBe(true);
    expect(canMutateSubcontracts(true, 'archived')).toBe(false);
  });

  it('prevents Load More from racing with an active refresh or initial list load', () => {
    expect(
      canLoadMoreSubcontracts({
        hasNextCursor: true,
        loadingMore: false,
        loadingList: false,
        refreshing: false,
        isOfflineOrReadOnly: false,
        allowed: true,
      }),
    ).toBe(true);
    expect(
      canLoadMoreSubcontracts({
        hasNextCursor: true,
        loadingMore: false,
        loadingList: false,
        refreshing: true,
        isOfflineOrReadOnly: false,
        allowed: true,
      }),
    ).toBe(false);
    expect(
      canLoadMoreSubcontracts({
        hasNextCursor: true,
        loadingMore: false,
        loadingList: true,
        refreshing: false,
        isOfflineOrReadOnly: false,
        allowed: true,
      }),
    ).toBe(false);
    expect(
      canLoadMoreSubcontracts({
        hasNextCursor: true,
        loadingMore: true,
        loadingList: false,
        refreshing: false,
        isOfflineOrReadOnly: false,
        allowed: true,
      }),
    ).toBe(false);
    expect(
      canLoadMoreSubcontracts({
        hasNextCursor: false,
        loadingMore: false,
        loadingList: false,
        refreshing: false,
        isOfflineOrReadOnly: false,
        allowed: true,
      }),
    ).toBe(false);
  });

  it('enforces package and certificate status action rules', () => {
    const activePkg = makeSubcontract({ status: 'active', approvedCertCount: 0 });
    const terminatedPkg = makeSubcontract({ status: 'terminated', approvedCertCount: 0 });
    const withApprovedPkg = makeSubcontract({ status: 'active', approvedCertCount: 1 });
    const draftCert = makeCert({ status: 'draft' });
    const submittedCert = makeCert({ status: 'submitted' });
    const approvedCert = makeCert({ status: 'approved' });
    const rejectedCert = makeCert({ status: 'rejected' });

    expect(canCreateCertForSubcontract(activePkg, true)).toBe(true);
    expect(canCreateCertForSubcontract(terminatedPkg, true)).toBe(false);
    expect(canDeleteSubcontractPackage(activePkg, true)).toBe(true);
    expect(canDeleteSubcontractPackage(withApprovedPkg, true)).toBe(false);

    expect(canEditSubcontractCert(draftCert, true)).toBe(true);
    expect(canEditSubcontractCert(submittedCert, true)).toBe(true);
    expect(canEditSubcontractCert(approvedCert, true)).toBe(false);
    expect(canEditSubcontractCert(rejectedCert, true)).toBe(false);

    expect(canApproveSubcontractCert(submittedCert, activePkg, true)).toBe(true);
    expect(canApproveSubcontractCert(draftCert, activePkg, true)).toBe(true);
    expect(canApproveSubcontractCert(submittedCert, terminatedPkg, true)).toBe(false);
    expect(canApproveSubcontractCert(approvedCert, activePkg, true)).toBe(false);

    expect(canRejectSubcontractCert(submittedCert, true)).toBe(true);
    expect(canRejectSubcontractCert(rejectedCert, true)).toBe(false);

    expect(canDeleteSubcontractCert(draftCert, true)).toBe(true);
    expect(canDeleteSubcontractCert(submittedCert, true)).toBe(true);
    expect(canDeleteSubcontractCert(rejectedCert, true)).toBe(true);
    expect(canDeleteSubcontractCert(approvedCert, true)).toBe(false);
  });

  it('statically gates mobile entry and sheet rendering on canManage === true', () => {
    const pulseSrc = readFileSync(join(SRC_ROOT, 'screens/teamwork/ProjectsPulseView.tsx'), 'utf8');
    const wsSrc = readFileSync(
      join(SRC_ROOT, 'screens/teamwork/TeamworkWorkspaceScreen.tsx'),
      'utf8',
    );
    const sheetSrc = readFileSync(
      join(SRC_ROOT, 'screens/teamwork/ProjectSubcontractsSheet.tsx'),
      'utf8',
    );

    expect(pulseSrc).toContain('onOpenSubcontracts && headerName && headerCanManage');
    expect(wsSrc).toContain('subcontractsTarget && subcontractsTarget.canManage');
    expect(wsSrc).toContain('if (!target.canManage) return;');
    expect(sheetSrc).toContain('const allowed = canAccessSubcontracts(canManage);');
    expect(sheetSrc).toContain('if (!allowed)');
    expect(sheetSrc).toContain('if (!effectiveCanManage)');
  });
});

describe('exact BigInt decimal math for certificates, retention, and over-contract projection', () => {
  it('handles huge 14-digit VND amounts with zero floating-point loss', () => {
    const preview = computeSubcontractCertPreview({
      claimedAmount: '98765432101234',
      certifiedAmount: '98765432101234',
      retentionPercent: '5.00',
      currency: 'VND',
      locale: 'en',
    });
    expect(preview.ok).toBe(true);
    if (!preview.ok) return;
    expect(preview.claimedAmount).toBe('98765432101234.00');
    expect(preview.certifiedAmount).toBe('98765432101234.00');
    // 98765432101234 * 5 / 100 = 4938271605061.7 -> VND 0dp HALF_UP = 4938271605062
    expect(preview.retentionHeld).toBe('4938271605062.00');
    expect(preview.netPayable).toBe('93827160496172.00');
    expect(preview.isZeroNetPayable).toBe(false);
    expect(preview.isManualRetention).toBe(false);
  });

  it('distinguishes blank auto-retention from explicit 0 retention override', () => {
    const autoPreview = computeSubcontractCertPreview({
      claimedAmount: '100000000',
      certifiedAmount: '100000000',
      retentionPercent: '5.00',
      currency: 'VND',
      locale: 'en',
    });
    expect(autoPreview.ok).toBe(true);
    if (autoPreview.ok) {
      expect(autoPreview.isManualRetention).toBe(false);
      expect(autoPreview.retentionHeld).toBe('5000000.00');
      expect(autoPreview.netPayable).toBe('95000000.00');
    }

    const explicitZero = computeSubcontractCertPreview({
      claimedAmount: '100000000',
      certifiedAmount: '100000000',
      explicitRetentionHeld: '0',
      retentionPercent: '5.00',
      currency: 'VND',
      locale: 'en',
    });
    expect(explicitZero.ok).toBe(true);
    if (explicitZero.ok) {
      expect(explicitZero.isManualRetention).toBe(true);
      expect(explicitZero.retentionHeld).toBe('0.00');
      expect(explicitZero.netPayable).toBe('100000000.00');
    }
  });

  it('rounds USD retention to 2 decimal places using HALF_UP', () => {
    const preview = computeSubcontractCertPreview({
      claimedAmount: '1000.33',
      certifiedAmount: '1000.33',
      retentionPercent: '5.00',
      currency: 'USD',
      locale: 'en',
    });
    expect(preview.ok).toBe(true);
    if (!preview.ok) return;
    // 1000.33 * 0.05 = 50.0165 -> 50.02
    expect(preview.retentionHeld).toBe('50.02');
    expect(preview.netPayable).toBe('950.31');
  });

  it('rejects certifiedAmount > claimedAmount and retentionHeld > certifiedAmount', () => {
    const overClaimed = computeSubcontractCertPreview({
      claimedAmount: '50000000',
      certifiedAmount: '60000000',
      retentionPercent: '5.00',
      currency: 'VND',
      locale: 'en',
    });
    expect(overClaimed).toEqual({ ok: false, reason: 'certifiedExceedsClaimed' });

    const overCertified = computeSubcontractCertPreview({
      claimedAmount: '50000000',
      certifiedAmount: '50000000',
      explicitRetentionHeld: '60000000',
      retentionPercent: '5.00',
      currency: 'VND',
      locale: 'en',
    });
    expect(overCertified).toEqual({ ok: false, reason: 'retentionExceedsCertified' });
  });

  it('flags zero net payable when retention equals certified amount', () => {
    const zeroNet = computeSubcontractCertPreview({
      claimedAmount: '10000000',
      certifiedAmount: '10000000',
      explicitRetentionHeld: '10000000',
      retentionPercent: '5.00',
      currency: 'VND',
      locale: 'en',
    });
    expect(zeroNet.ok).toBe(true);
    if (!zeroNet.ok) return;
    expect(zeroNet.netPayable).toBe('0.00');
    expect(zeroNet.isZeroNetPayable).toBe(true);
  });

  it('computes over-contract projection accurately without floats', () => {
    const within = computeOverContractProjection({
      cumulativeCertified: '300000000.00',
      certCertifiedAmount: '200000000.00',
      contractAmount: '500000000.00',
      currency: 'VND',
    });
    expect(within.isOverContract).toBe(false);
    expect(within.projectedCumulative).toBe('500000000.00');
    expect(within.overAmount).toBe('0.00');
    expect(within.remainingAfterApproval).toBe('0.00');
    expect(within.projectedPercent).toBe('100.00');

    const over = computeOverContractProjection({
      cumulativeCertified: '420000000.00',
      certCertifiedAmount: '130000000.00',
      contractAmount: '500000000.00',
      currency: 'VND',
    });
    expect(over.isOverContract).toBe(true);
    expect(over.projectedCumulative).toBe('550000000.00');
    expect(over.overAmount).toBe('50000000.00');
    expect(over.remainingAfterApproval).toBe('-50000000.00');
    expect(over.projectedPercent).toBe('110.00');
    expect(isSubcontractRemainingNegative(over.remainingAfterApproval)).toBe(true);
  });

  it('clamps progress bar width and computes BOQ variance headroom', () => {
    expect(computeSubcontractProgressBarPct('0.00')).toBe(0);
    expect(computeSubcontractProgressBarPct('45.50')).toBe(46);
    expect(computeSubcontractProgressBarPct('135.00')).toBe(100);
    expect(computeSubcontractProgressBarPct('-5.00')).toBe(0);

    const variance = computeSubcontractBoqVariance(
      makeSubcontract({ contractAmount: '500000000.00', currency: 'VND' }),
      makeBudgetLine({ code: 'MEP-01', revisedAmount: '450000000.00', status: 'active' }),
    );
    expect(variance).toEqual({
      code: 'MEP-01',
      isArchived: false,
      isOverBoq: true,
      deltaAmount: '50000000.00',
      currency: 'VND',
    });
  });

  it('validates money, currency resolution, retention percent, code, and YYYY-MM-DD inputs', () => {
    expect(resolveSubcontractProjectCurrency('VND')).toBe('VND');
    expect(resolveSubcontractProjectCurrency('USD')).toBe('USD');
    expect(resolveSubcontractProjectCurrency('EUR')).toBeNull();
    expect(resolveSubcontractProjectCurrency(null)).toBe('VND');

    expect(
      normalizeSubcontractMoneyInput('125000000', {
        allowZero: false,
        currency: 'VND',
        locale: 'en',
      }),
    ).toBe('125000000.00');
    expect(
      normalizeSubcontractMoneyInput('1250.5', {
        allowZero: false,
        currency: 'USD',
        locale: 'en',
      }),
    ).toBe('1250.50');
    // VND rounds HALF_UP to whole VND matching server behavior
    expect(
      normalizeSubcontractMoneyInput('1250.5', {
        allowZero: false,
        currency: 'VND',
        locale: 'en',
      }),
    ).toBe('1251.00');
    expect(
      normalizeSubcontractMoneyInput('0', {
        allowZero: false,
        currency: 'VND',
        locale: 'en',
      }),
    ).toBeNull();
    expect(
      normalizeSubcontractMoneyInput('0', {
        allowZero: true,
        currency: 'VND',
        locale: 'en',
      }),
    ).toBe('0.00');

    expect(normalizeSubcontractRetentionPercent('5')).toBe('5.00');
    expect(normalizeSubcontractRetentionPercent('50')).toBe('50.00');
    expect(normalizeSubcontractRetentionPercent('50.01')).toBeNull();
    expect(toSubcontractInputAmountString('500000000.00', 'VND')).toBe('500000000');
    expect(toSubcontractInputAmountString('1250.50', 'USD')).toBe('1250.50');
    expect(isValidSubcontractCode('SC-01_A')).toBe(true);
    expect(isValidSubcontractCode('bad code!')).toBe(false);
    expect(isValidLocalDateString('2026-04-30')).toBe(true);
    expect(isValidLocalDateString('2026-02-30')).toBe(false);
  });
});

describe('Decide Certificate concurrency snapshot stability & archived BOQ guard', () => {
  it('pins expectedUpdatedAt and expectedSubcontractUpdatedAt on open and disables recordExpense when BOQ line is archived', () => {
    const pkg = makeSubcontract({ updatedAt: '2026-04-05T10:00:00.000Z' });
    const cert = makeCert({ updatedAt: '2026-04-29T09:00:00.000Z', retentionHeld: '0.00' });
    const archivedBoq = makeBudgetLine({ status: 'archived' });

    expect(isLinkedBudgetLineArchived(archivedBoq)).toBe(true);
    expect(isLinkedBudgetLineArchived(makeBudgetLine({ status: 'active' }))).toBe(false);

    const snapshot = createDecideCertSnapshot({
      cert,
      subcontract: pkg,
      budgetLine: archivedBoq,
      canApprove: true,
      todayIso: '2026-04-30',
      locale: 'en',
    });

    expect(snapshot.expectedUpdatedAt).toBe('2026-04-29T09:00:00.000Z');
    expect(snapshot.expectedSubcontractUpdatedAt).toBe('2026-04-05T10:00:00.000Z');
    expect(snapshot.decision).toBe('approve');
    expect(snapshot.recordExpense).toBe(false);
    expect(snapshot.retentionHeld).toBe('0');
    expect(snapshot.retentionTouched).toBe(true);
  });

  it('never overwrites user decision or pinned tokens during background refetch', () => {
    const pkgV1 = makeSubcontract({ updatedAt: '2026-04-05T10:00:00.000Z' });
    const certV1 = makeCert({ updatedAt: '2026-04-29T09:00:00.000Z', status: 'submitted' });
    const snapshot = createDecideCertSnapshot({
      cert: certV1,
      subcontract: pkgV1,
      budgetLine: makeBudgetLine({ status: 'active' }),
      canApprove: true,
      todayIso: '2026-04-30',
      locale: 'en',
    });
    const editedSnapshot = {
      ...snapshot,
      decision: 'reject' as const,
      inspectionNotes: 'Chua du ho so nghiem thu',
      recordExpense: false,
      allowOverContract: true,
    };

    // Background refetch delivers newer timestamps while cert is still submitted
    const pkgV2 = makeSubcontract({ updatedAt: '2026-04-29T11:00:00.000Z' });
    const certV2 = makeCert({ updatedAt: '2026-04-29T11:05:00.000Z', status: 'submitted' });

    const action = shouldReinitDecideCertSnapshot({
      open: true,
      currentSnapshot: editedSnapshot,
      waitingReload: false,
      cert: certV2,
      subcontract: pkgV2,
    });
    expect(action).toBe('none');

    // Explicit "Reload latest" sets waitingReload=true -> reinitializes only when fresh version arrives
    const reloadAction = shouldReinitDecideCertSnapshot({
      open: true,
      currentSnapshot: editedSnapshot,
      waitingReload: true,
      cert: certV2,
      subcontract: pkgV2,
    });
    expect(reloadAction).toBe('init');

    // Already approved concurrently -> close modal cleanly
    const approvedCert = makeCert({ updatedAt: '2026-04-29T11:10:00.000Z', status: 'approved' });
    expect(
      shouldReinitDecideCertSnapshot({
        open: true,
        currentSnapshot: editedSnapshot,
        waitingReload: true,
        cert: approvedCert,
        subcontract: pkgV2,
      }),
    ).toBe('close-already-decided');
  });
});

describe('RPC wrappers, error classification, fencing, locking, and click-only @Vy advisor', () => {
  it('classifies stale, over-contract, archived BOQ, conflicts, forbidden, MFA/step-up, and offline errors', () => {
    expect(isSubcontractStaleError(makeKernelError('PROJECT_SUBCONTRACT_CERT_STALE'))).toBe(true);
    expect(isSubcontractStaleError(makeKernelError('PROJECT_SUBCONTRACT_STALE'))).toBe(true);
    expect(classifySubcontractError(makeKernelError('PROJECT_SUBCONTRACT_CERT_STALE')).kind).toBe(
      'stale',
    );
    expect(classifySubcontractError(makeKernelError('PROJECT_SUBCONTRACT_STALE')).kind).toBe(
      'stale',
    );

    expect(
      isSubcontractBudgetLineArchivedError(makeKernelError('PROJECT_BUDGET_LINE_ARCHIVED', 400)),
    ).toBe(true);
    expect(
      classifySubcontractError(makeKernelError('PROJECT_BUDGET_LINE_ARCHIVED', 400)).kind,
    ).toBe('boq-archived');

    expect(
      isSubcontractOverContractError(
        makeKernelError('PROJECT_SUBCONTRACT_CERT_OVER_CONTRACT', 400),
      ),
    ).toBe(true);
    expect(
      classifySubcontractError(makeKernelError('PROJECT_SUBCONTRACT_CERT_OVER_CONTRACT', 400)).kind,
    ).toBe('over-contract');

    expect(
      classifySubcontractError(makeKernelError('PROJECT_SUBCONTRACT_CODE_EXISTS', 409)).kind,
    ).toBe('conflict');
    expect(
      classifySubcontractError(makeKernelError('PROJECT_SUBCONTRACT_HAS_APPROVED_CERTS', 409)).kind,
    ).toBe('conflict');
    expect(classifySubcontractError(makeKernelError('FORBIDDEN', 403)).kind).toBe('forbidden');
    expect(classifySubcontractError(makeKernelError('MFA_REQUIRED', 403)).kind).toBe('mfa');
    expect(classifySubcontractError(makeKernelError('STEP_UP_REQUIRED', 403)).kind).toBe('mfa');
    expect(classifySubcontractError(new TypeError('Network request failed')).kind).toBe('offline');

    // Idempotency retention rules
    expect(shouldRetainSubcontractIdempotencyKeyAfterError('offline')).toBe(true);
    expect(shouldRetainSubcontractIdempotencyKeyAfterError('generic')).toBe(true);
    expect(shouldRetainSubcontractIdempotencyKeyAfterError('mfa')).toBe(true);
    expect(shouldRetainSubcontractIdempotencyKeyAfterError('stale')).toBe(false);
    expect(shouldRetainSubcontractIdempotencyKeyAfterError('over-contract')).toBe(false);
    expect(shouldRetainSubcontractIdempotencyKeyAfterError('boq-archived')).toBe(false);
    expect(shouldRetainSubcontractIdempotencyKeyAfterError('conflict')).toBe(false);
  });

  it('invokes all 12 projects.subcontracts.* RPCs plus BOQ and Site Logs pickers with exact shapes', async () => {
    const client = makeMockClient();
    const crypto = fakeCrypto(7);
    const pkg = makeSubcontract();
    const cert = makeCert();
    const summary = makeSummary();
    const proposal: SubcontractAdvisorProposal = {
      id: 'prop-1',
      kind: 'create_verification_task',
      priority: 'high',
      subcontractId: pkg.id,
      subcontractCode: pkg.code,
      certificateId: cert.id,
      certNo: cert.certNo,
      title: 'Kiem tra ho so nghiem thu dot 2',
      description: 'Doi chieu nhat ky cong truong va anh hien truong truoc khi duyet',
      rationale: 'Chua co du anh hien truong',
      flagCodes: ['SITE_LOG_NO_PHOTOS'],
      tainted: true,
      humanApprovalRequired: true,
    };

    vi.mocked(client.projects.subcontracts.list).mockResolvedValue({
      projectId: 'proj-1',
      items: [pkg],
      summary,
      nextCursor: null,
      canManage: true,
    });
    vi.mocked(client.projects.subcontracts.get).mockResolvedValue({
      subcontract: pkg,
      budgetLine: makeBudgetLine(),
      certs: [cert],
      canManage: true,
    });
    vi.mocked(client.projects.subcontracts.summary).mockResolvedValue({
      summary,
      canManage: true,
    });
    vi.mocked(client.projects.subcontracts.create).mockResolvedValue({
      subcontract: pkg,
      summary,
    });
    vi.mocked(client.projects.subcontracts.update).mockResolvedValue({
      subcontract: pkg,
      summary,
    });
    vi.mocked(client.projects.subcontracts.delete).mockResolvedValue({
      projectId: 'proj-1',
      subcontractId: pkg.id,
      deleted: true,
      summary,
    });
    vi.mocked(client.projects.subcontracts.createCert).mockResolvedValue({
      cert,
      subcontract: pkg,
      summary,
    });
    vi.mocked(client.projects.subcontracts.updateCert).mockResolvedValue({
      cert,
      subcontract: pkg,
      summary,
    });
    vi.mocked(client.projects.subcontracts.decideCert).mockResolvedValue({
      cert: { ...cert, status: 'approved' },
      subcontract: pkg,
      expenseId: 'exp-1',
      summary,
      marginSummary: null,
    });
    vi.mocked(client.projects.subcontracts.deleteCert).mockResolvedValue({
      projectId: 'proj-1',
      subcontractId: pkg.id,
      certId: cert.id,
      deleted: true,
      subcontract: pkg,
      summary,
    });
    vi.mocked(client.projects.subcontracts.advisor).mockResolvedValue({
      projectId: 'proj-1',
      projectName: 'Du an Vinhomes',
      subcontractId: pkg.id,
      certificateId: null,
      asOfDate: '2026-04-29',
      locale: 'vi',
      mode: 'deterministic',
      aiState: 'off',
      fallbackReason: 'off',
      agent: 'gm',
      operation: 'projects.subcontract_advisor',
      summary: 'Deterministic audit complete.',
      stats: {
        currency: 'VND',
        scannedPackageCount: 1,
        scannedCertCount: 2,
        pendingCertCount: 1,
        totalContracted: '500000000.00',
        totalCertified: '150000000.00',
        totalPendingGross: '100000000.00',
        totalPendingNetPayable: '95000000.00',
        totalRemaining: '350000000.00',
        criticalCount: 0,
        warnCount: 1,
        infoCount: 0,
        missingEvidenceCertCount: 0,
        overContractCertCount: 0,
        retentionAnomalyCertCount: 0,
        boqRiskCount: 0,
        staleCertCount: 0,
      },
      highlights: ['1 phieu nghiem thu cho duyet'],
      findings: [],
      clarificationChecklistDraft: '- Xac nhan bien ban nghiem thu khoi luong dot 2',
      proposals: [proposal],
      verifiedFlagCodes: ['SITE_LOG_NO_PHOTOS'],
      notice: null,
      tainted: true,
      humanApprovalRequired: true,
    });
    vi.mocked(client.projects.subcontracts.applyProposal).mockResolvedValue({
      taskId: 'task-1',
      subcontractId: pkg.id,
      certificateId: cert.id,
      kind: 'create_verification_task',
      tainted: true,
    });
    vi.mocked(client.projects.budgetLines!.list).mockResolvedValue({
      projectId: 'proj-1',
      projectCurrency: 'EUR',
      lines: [
        {
          id: 'boq-1',
          projectId: 'proj-1',
          code: 'MEP-01',
          name: 'Co dien',
          category: 'subcontractor',
          unit: 'goi',
          plannedQuantity: '1',
          plannedUnitRate: '600000000.0000',
          plannedAmount: '600000000.00',
          revisedAmount: '600000000.00',
          actualCommittedAmount: '150000000.00',
          actualSpentAmount: '142500000.00',
          varianceAmount: '450000000.00',
          utilizationPct: '25.00',
          alertThresholdPct: 85,
          alertState: 'ok',
          currency: 'VND',
          status: 'active',
          changeOrderId: null,
          notes: '',
          sortOrder: 1,
          createdAt: '2026-04-01T08:00:00.000Z',
          updatedAt: '2026-04-01T08:00:00.000Z',
        },
      ],
      summary: {
        currency: 'VND',
        activeLineCount: 1,
        archivedLineCount: 0,
        totalPlanned: '600000000.00',
        totalRevised: '600000000.00',
        totalActualCommitted: '150000000.00',
        totalActualSpent: '142500000.00',
        totalVariance: '450000000.00',
        overBudgetLineCount: 0,
        warningLineCount: 0,
      },
      canManage: true,
    } as never);
    vi.mocked(client.projects.siteLogs!.list).mockResolvedValue({
      items: [
        {
          id: 'log-1',
          logDate: '2026-04-28',
          title: 'Lap dat ong gio tang 2',
          photos: [{ id: 'p-1' }, { id: 'p-2' }],
        },
      ],
    } as never);

    const listRes = await listProjectSubcontractsOnServer({
      client,
      projectId: 'proj-1',
      status: 'active',
    });
    expect(listRes.ok).toBe(true);
    expect(client.projects.subcontracts.list).toHaveBeenCalledWith({
      projectId: 'proj-1',
      status: 'active',
      limit: 50,
    });

    const getRes = await getProjectSubcontractOnServer({
      client,
      projectId: 'proj-1',
      subcontractId: pkg.id,
    });
    expect(getRes.ok).toBe(true);

    const sumRes = await getProjectSubcontractSummaryOnServer({
      client,
      projectId: 'proj-1',
    });
    expect(sumRes.ok).toBe(true);

    const createRes = await createProjectSubcontractOnServer({
      client,
      crypto,
      projectId: 'proj-1',
      code: 'SC-01',
      vendorName: 'Minh Phat',
      title: 'MEP',
      contractAmount: '500000000.00',
      currency: 'VND',
      retentionPercent: '5.00',
      status: 'active',
    });
    expect(createRes.ok).toBe(true);

    const updateRes = await updateProjectSubcontractOnServer({
      client,
      crypto,
      projectId: 'proj-1',
      subcontractId: pkg.id,
      expectedUpdatedAt: pkg.updatedAt,
      title: 'MEP updated',
    });
    expect(updateRes.ok).toBe(true);

    const delRes = await deleteProjectSubcontractOnServer({
      client,
      crypto,
      projectId: 'proj-1',
      subcontractId: pkg.id,
    });
    expect(delRes.ok).toBe(true);

    const createCertRes = await createProjectSubcontractCertOnServer({
      client,
      crypto,
      projectId: 'proj-1',
      subcontractId: pkg.id,
      periodFrom: '2026-04-01',
      periodTo: '2026-04-30',
      workSummary: 'Dot 2',
      claimedAmount: '100000000.00',
      certifiedAmount: '100000000.00',
      retentionHeld: '0.00',
      status: 'submitted',
    });
    expect(createCertRes.ok).toBe(true);

    const updateCertRes = await updateProjectSubcontractCertOnServer({
      client,
      crypto,
      projectId: 'proj-1',
      subcontractId: pkg.id,
      certId: cert.id,
      expectedUpdatedAt: cert.updatedAt,
      workSummary: 'Dot 2 cap nhat',
    });
    expect(updateCertRes.ok).toBe(true);

    const decideRes = await decideProjectSubcontractCertOnServer({
      client,
      crypto,
      projectId: 'proj-1',
      subcontractId: pkg.id,
      certId: cert.id,
      expectedUpdatedAt: cert.updatedAt,
      expectedSubcontractUpdatedAt: pkg.updatedAt,
      decision: 'approve',
      certifiedAmount: '100000000.00',
      retentionHeld: '5000000.00',
      allowOverContract: false,
      recordExpense: true,
      incurredOn: '2026-04-30',
      billable: true,
      idempotencyKey: 'idem-decide-1',
    });
    expect(decideRes.ok).toBe(true);
    expect(client.projects.subcontracts.decideCert).toHaveBeenCalledWith(
      expect.objectContaining({
        expectedUpdatedAt: cert.updatedAt,
        expectedSubcontractUpdatedAt: pkg.updatedAt,
        decision: 'approve',
        allowOverContract: false,
        recordExpense: true,
        idempotencyKey: 'idem-decide-1',
      }),
    );

    const delCertRes = await deleteProjectSubcontractCertOnServer({
      client,
      crypto,
      projectId: 'proj-1',
      subcontractId: pkg.id,
      certId: cert.id,
    });
    expect(delCertRes.ok).toBe(true);

    const advisorRes = await runProjectSubcontractsAdvisorOnServer({
      client,
      projectId: 'proj-1',
      subcontractId: pkg.id,
      locale: 'vi',
    });
    expect(advisorRes.ok).toBe(true);
    if (advisorRes.ok) {
      expect(advisorRes.value.tainted).toBe(true);
      expect(advisorRes.value.humanApprovalRequired).toBe(true);
    }

    const applyRes = await applyProjectSubcontractProposalOnServer({
      client,
      crypto,
      projectId: 'proj-1',
      proposal,
      idempotencyKey: 'idem-prop-1',
    });
    expect(applyRes.ok).toBe(true);
    expect(client.projects.subcontracts.applyProposal).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: 'proj-1',
        subcontractId: pkg.id,
        certificateId: cert.id,
        kind: 'create_verification_task',
        idempotencyKey: 'idem-prop-1',
      }),
    );

    const boqRes = await loadSubcontractBoqLinesOnServer({
      client,
      projectId: 'proj-1',
    });
    expect(boqRes.projectCurrency).toBe('EUR');
    expect(boqRes.lines).toHaveLength(1);
    expect(boqRes.lines[0]?.code).toBe('MEP-01');

    const logsRes = await loadSubcontractSiteLogsOnServer({
      client,
      projectId: 'proj-1',
      fromDate: '2026-04-01',
      toDate: '2026-04-30',
    });
    expect(logsRes).toHaveLength(1);
    expect(logsRes[0]?.photoCount).toBe(2);
  });

  it('builds stable proposal signatures and preserves idempotency keys across retries', () => {
    const crypto = fakeCrypto(13);
    const proposal: SubcontractAdvisorProposal = {
      id: 'prop-1',
      kind: 'create_audit_checklist_task',
      priority: 'high',
      subcontractId: 'sub-1',
      subcontractCode: 'SC-01',
      certificateId: 'cert-1',
      certNo: 2,
      title: 'Kiem tra ty le giu lai bao hanh 5%',
      description: 'Xac minh muc giu lai cua phieu dot 2 truoc khi duyet chi',
      rationale: 'Muc giu lai hien tai lech 5% theo hop dong',
      flagCodes: ['RETENTION_BELOW_CONTRACT'],
      tainted: true,
      humanApprovalRequired: true,
    };

    const sig1 = buildSubcontractProposalSignature(proposal);
    const sig2 = buildSubcontractProposalSignature({ ...proposal });
    expect(sig1).toBe(sig2);

    const key1 = sharedSubcontractsIdempotencyStore.getOrCreate(
      'scope-a',
      `proposal:${proposal.id}`,
      sig1,
      crypto,
    );
    const key2 = sharedSubcontractsIdempotencyStore.getOrCreate(
      'scope-a',
      `proposal:${proposal.id}`,
      sig2,
      crypto,
    );
    expect(key1).toBe(key2);
    sharedSubcontractsIdempotencyStore.clearAll();
  });

  it('fences stale async responses and serializes single-flight actions', async () => {
    const fence = createSubcontractsRequestFence();
    const t1 = fence.next('scope-1', 'proj-1');
    const t2 = fence.next('scope-1', 'proj-1');
    expect(fence.isCurrent(t1)).toBe(false);
    expect(fence.isCurrent(t2)).toBe(true);
    fence.invalidate();
    expect(fence.isCurrent(t2)).toBe(false);

    const lock = createSubcontractsActionLock();
    let active = 0;
    let peak = 0;
    const run = async () => {
      if (!lock.tryAcquire('cert:decide:1')) return 'blocked';
      try {
        active += 1;
        peak = Math.max(peak, active);
        await Promise.resolve();
        return 'ran';
      } finally {
        active -= 1;
        lock.release('cert:decide:1');
      }
    };
    const [r1, r2] = await Promise.all([run(), run()]);
    expect(peak).toBe(1);
    expect([r1, r2].sort()).toEqual(['blocked', 'ran']);
  });

  it('maps all status, aiState, flag, and proposal label keys to valid i18n keys', () => {
    for (const st of ['draft', 'active', 'completed', 'terminated'] as const) {
      expect(MESSAGES.vi[subcontractStatusLabelKey(st)]).toBeTruthy();
      expect(MESSAGES.en[subcontractStatusLabelKey(st)]).toBeTruthy();
    }
    for (const cst of ['draft', 'submitted', 'approved', 'rejected'] as const) {
      expect(MESSAGES.vi[subcontractCertStatusLabelKey(cst)]).toBeTruthy();
      expect(MESSAGES.en[subcontractCertStatusLabelKey(cst)]).toBeTruthy();
    }
    expect(subcontractAdvisorAiStateLabelKey('used')).toBeNull();
    for (const aiState of [
      'off',
      'paused',
      'forbidden',
      'budget',
      'busy',
      'refused',
      'unavailable',
    ] as const) {
      const key = subcontractAdvisorAiStateLabelKey(aiState);
      expect(key).not.toBeNull();
      if (key) {
        expect(MESSAGES.vi[key]).toBeTruthy();
        expect(MESSAGES.en[key]).toBeTruthy();
      }
    }
    for (const kind of ['create_verification_task', 'create_audit_checklist_task'] as const) {
      expect(MESSAGES.vi[subcontractAdvisorProposalKindLabelKey(kind)]).toBeTruthy();
      expect(MESSAGES.en[subcontractAdvisorProposalKindLabelKey(kind)]).toBeTruthy();
    }
    for (const flag of [
      'NO_SUBCONTRACTS',
      'NO_PENDING_CERTS',
      'MISSING_SITE_LOG',
      'DRAFT_SITE_LOG',
      'SITE_LOG_NO_PHOTOS',
      'OVER_CONTRACT_CLAIM',
      'NEAR_CONTRACT_CEILING',
      'RETENTION_BELOW_CONTRACT',
      'BOQ_LINE_ARCHIVED',
      'BOQ_UNALLOCATED',
      'BOQ_HEADROOM_EXCEEDED',
      'STALE_SUBMITTED_CERT',
      'INCOMPLETE_CERT_PERIOD',
    ] as const) {
      expect(MESSAGES.vi[subcontractAdvisorFlagLabelKey(flag)]).toBeTruthy();
      expect(MESSAGES.en[subcontractAdvisorFlagLabelKey(flag)]).toBeTruthy();
    }
  });
});

describe('click-only @Vy compliance, mobile hygiene, runtime wipe, and VI/EN i18n parity', () => {
  it('verifies SubcontractAdvisorCard is strictly click-only with zero coworker chat patterns', () => {
    const advisorSrc = readFileSync(
      join(SRC_ROOT, 'screens/teamwork/SubcontractAdvisorCard.tsx'),
      'utf8',
    );
    const sheetSrc = readFileSync(
      join(SRC_ROOT, 'screens/teamwork/ProjectSubcontractsSheet.tsx'),
      'utf8',
    );

    // Must not call runProjectSubcontractsAdvisorOnServer or handleRunAdvisor inside any useEffect block
    const useEffectBlocks: string[] = [];
    for (const match of advisorSrc.matchAll(/\buseEffect\s*\(/g)) {
      const start = match.index ?? 0;
      let depth = 0;
      let end = start;
      for (let i = start; i < advisorSrc.length; i += 1) {
        const ch = advisorSrc[i];
        if (ch === '(') depth += 1;
        else if (ch === ')') {
          depth -= 1;
          if (depth === 0) {
            end = i + 1;
            break;
          }
        }
      }
      useEffectBlocks.push(advisorSrc.slice(start, end));
    }
    expect(useEffectBlocks.length).toBeGreaterThan(0);
    for (const block of useEffectBlocks) {
      expect(block).not.toContain('runProjectSubcontractsAdvisorOnServer');
      expect(block).not.toContain('handleRunAdvisor');
    }
    expect(advisorSrc.match(/runProjectSubcontractsAdvisorOnServer\s*\(/g)).toHaveLength(1);
    expect(sheetSrc).not.toContain('runProjectSubcontractsAdvisorOnServer');
    expect(advisorSrc).toContain('sharePort.copyText(');

    // Never add "Hoi <coworker>" or coworker chat drawer/switcher
    for (const src of [advisorSrc, sheetSrc]) {
      expect(src).not.toMatch(/Hỏi\s+(Ly|Uy|Dy|My|Ty|Vy)/i);
      expect(src).not.toMatch(/Ask\s+(Ly|Uy|Dy|My|Ty)/i);
      expect(src).not.toMatch(/coworkerChat|chatDrawer|chatSwitcher/i);
    }
  });

  it('wipes sharedSubcontractsIdempotencyStore on session wipe in runtime.ts', () => {
    const runtimeSrc = readFileSync(join(SRC_ROOT, 'runtime.ts'), 'utf8');
    expect(runtimeSrc).toContain('sharedSubcontractsIdempotencyStore');
    expect(runtimeSrc).toContain('sharedSubcontractsIdempotencyStore.clearAll()');
  });

  it('enforces mobile hygiene (zero console.*, zero hardcoded UUIDs, zero em dashes, zero float money parsing)', () => {
    const files = [
      'screens/teamwork/i18n-subcontracts.ts',
      'screens/teamwork/subcontracts-model.ts',
      'screens/teamwork/SubcontractAdvisorCard.tsx',
      'screens/teamwork/ProjectSubcontractsSheet.tsx',
    ];

    const uuidRegex = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
    const consoleRegex = /\bconsole\.(log|info|debug|warn|error|trace)\b/;
    const dashRegex = /[\u2014\u2013]/;

    for (const rel of files) {
      const content = readFileSync(join(SRC_ROOT, rel), 'utf8');
      expect(content.startsWith('// SPDX-License-Identifier: AGPL-3.0-only')).toBe(true);
      expect(content).not.toMatch(consoleRegex);
      expect(content).not.toMatch(uuidRegex);
      expect(content).not.toMatch(dashRegex);
      expect(content).not.toMatch(/\bparseFloat\s*\(/);
    }
  });

  it('maintains strict 1:1 VI/EN key and placeholder parity with non-empty strings', () => {
    const viKeys = Object.keys(SUBCONTRACTS_MESSAGES_VI).sort();
    const enKeys = Object.keys(SUBCONTRACTS_MESSAGES_EN).sort();
    expect(viKeys).toEqual(enKeys);
    expect(viKeys.length).toBeGreaterThan(100);

    const placeholders = (text: string) =>
      [...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1] ?? '').sort();

    for (const key of viKeys) {
      const viVal = SUBCONTRACTS_MESSAGES_VI[key as keyof typeof SUBCONTRACTS_MESSAGES_VI];
      const enVal = SUBCONTRACTS_MESSAGES_EN[key as keyof typeof SUBCONTRACTS_MESSAGES_EN];
      expect(viVal.trim().length).toBeGreaterThan(0);
      expect(enVal.trim().length).toBeGreaterThan(0);
      expect(placeholders(viVal)).toEqual(placeholders(enVal));
      expect(viVal).not.toMatch(/Hỏi\s+(Ly|Uy|Dy|My|Ty)/i);
      expect(enVal).not.toMatch(/Ask\s+(Ly|Uy|Dy|My|Ty)/i);
    }
  });
});
