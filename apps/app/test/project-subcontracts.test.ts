// SPDX-License-Identifier: AGPL-3.0-only
// Projects Wave 40B Slice 2 (#12436): Unit tests for decimal.js financial math,
// currency rounding (VND 0dp / USD 2dp), overpayment projection, RBAC/archived permission helpers,
// request-generation fencing, all 10 typed oRPC wrappers, route view parsing, and VI/EN i18n parity.
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  PROJECT_SUBCONTRACT_AMOUNT_MAX,
  type ProjectSubcontractCertDecideResult,
  type ProjectSubcontractCertDeleteResult,
  type ProjectSubcontractCertItem,
  type ProjectSubcontractCertMutateResult,
  type ProjectSubcontractDeleteResult,
  type ProjectSubcontractDetail,
  type ProjectSubcontractItem,
  type ProjectSubcontractListResult,
  type ProjectSubcontractMutateResult,
  type ProjectSubcontractSummary,
  type ProjectSubcontractSummaryResult,
} from '@ludy/kernel-contract';
import { describe, expect, it, vi } from 'vitest';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import {
  canAccessSubcontractsTab,
  canApproveSubcontractCert,
  canCreateCertForSubcontract,
  canDeleteSubcontractCert,
  canDeleteSubcontractPackage,
  canEditSubcontractCert,
  canMutateSubcontracts,
  canRejectSubcontractCert,
  computeOverContractProjection,
  computeSubcontractCertPreview,
  createProjectSubcontract,
  createProjectSubcontractCert,
  createRequestFence,
  decideProjectSubcontractCert,
  deleteProjectSubcontract,
  deleteProjectSubcontractCert,
  extractSubcontractErrorCode,
  formatSubcontractAmount,
  getProjectSubcontract,
  getProjectSubcontractSummary,
  isSubcontractRemainingNegative,
  isSubcontractStaleError,
  listProjectSubcontracts,
  normalizeSubcontractMoneyInput,
  normalizeSubcontractRetentionPercent,
  parseSubcontractMoneyInput,
  parseSubcontractRetentionPercent,
  resolveSubcontractProjectCurrency,
  subcontractCertStatusBadgeVariant,
  subcontractProgressBarPct,
  subcontractStatusBadgeVariant,
  toInputAmountString,
  updateProjectSubcontract,
  updateProjectSubcontractCert,
  type ProjectSubcontractsRpcClient,
} from '../src/lib/project-subcontracts.ts';
import { parseProjectViewParam } from '../src/lib/projects.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const PROJECT_ID = '01900000-0000-7000-8000-000000040b01';
const SUB_ID = '01900000-0000-7000-8000-000000040b11';
const CERT_ID = '01900000-0000-7000-8000-000000040b21';
const USER_ID = '01900000-0000-7000-8000-000000040b51';

function sampleSummary(overrides: Partial<ProjectSubcontractSummary> = {}): ProjectSubcontractSummary {
  return {
    projectId: PROJECT_ID,
    subcontractCount: 1,
    activeCount: 1,
    completedCount: 0,
    totalContracted: '50000000.00',
    totalCertified: '10000000.00',
    totalRetentionHeld: '500000.00',
    totalNetPayable: '9500000.00',
    totalRemaining: '40000000.00',
    pendingCertCount: 1,
    currency: 'VND',
    ...overrides,
  };
}

function sampleSubcontract(overrides: Partial<ProjectSubcontractItem> = {}): ProjectSubcontractItem {
  return {
    id: SUB_ID,
    projectId: PROJECT_ID,
    budgetLineId: null,
    budgetLineCode: null,
    budgetLineName: null,
    code: 'SC-001',
    vendorName: 'Nhà thầu Cơ Điện Hoàng Long',
    vendorContact: '0909123456',
    title: 'Thi công hệ thống M&E tầng 1',
    scopeSummary: 'Lắp đặt tủ điện và dây dẫn chiếu sáng.',
    contractAmount: '50000000.00',
    currency: 'VND',
    retentionPercent: '5.00',
    startDate: '2026-12-01',
    dueDate: '2026-12-31',
    status: 'active',
    cumulativeCertified: '10000000.00',
    cumulativeRetentionHeld: '500000.00',
    cumulativeNetPayable: '9500000.00',
    remainingBalance: '40000000.00',
    certifiedPercent: '20.00',
    certCount: 1,
    approvedCertCount: 0,
    pendingCertCount: 1,
    createdBy: USER_ID,
    createdByName: 'Trần Minh',
    createdAt: '2026-12-20T08:00:00Z',
    updatedAt: '2026-12-20T09:00:00Z',
    ...overrides,
  };
}

function sampleCert(overrides: Partial<ProjectSubcontractCertItem> = {}): ProjectSubcontractCertItem {
  return {
    id: CERT_ID,
    projectId: PROJECT_ID,
    subcontractId: SUB_ID,
    certNo: 1,
    periodFrom: '2026-12-01',
    periodTo: '2026-12-15',
    siteLogId: null,
    siteLogDate: null,
    siteLogTitle: null,
    siteLogPhotoCount: 0,
    claimedAmount: '10000000.00',
    certifiedAmount: '10000000.00',
    retentionHeld: '500000.00',
    netPayable: '9500000.00',
    currency: 'VND',
    workSummary: 'Hoàn thành đi dây ống luồn tầng 1.',
    inspectionNotes: '',
    status: 'submitted',
    approvedBy: null,
    approvedByName: null,
    approvedAt: null,
    expenseId: null,
    createdBy: USER_ID,
    createdByName: 'Trần Minh',
    createdAt: '2026-12-21T08:00:00Z',
    updatedAt: '2026-12-21T09:00:00Z',
    ...overrides,
  };
}

function flattenStrings(obj: unknown, prefix = ''): Record<string, string> {
  const out: Record<string, string> = {};
  if (!obj || typeof obj !== 'object') return out;
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    const key = prefix ? `${prefix}.${k}` : k;
    if (typeof v === 'string') {
      out[key] = v;
    } else if (v && typeof v === 'object') {
      Object.assign(out, flattenStrings(v, key));
    }
  }
  return out;
}

describe('project-subcontracts decimal.js financial math', () => {
  it('normalizes money inputs including Vietnamese/English grouped thousands with VND 0dp and USD 2dp HALF_UP', () => {
    expect(normalizeSubcontractMoneyInput('12500000', { allowZero: false, currency: 'VND' })).toBe(
      '12500000.00',
    );
    // Vietnamese & English thousand-grouped inputs must NOT be misparsed as decimals
    expect(normalizeSubcontractMoneyInput('500.000', { allowZero: false, currency: 'VND' })).toBe(
      '500000.00',
    );
    expect(normalizeSubcontractMoneyInput('5.000.000', { allowZero: false, currency: 'VND' })).toBe(
      '5000000.00',
    );
    expect(normalizeSubcontractMoneyInput('5,000,000', { allowZero: false, currency: 'VND' })).toBe(
      '5000000.00',
    );
    expect(
      normalizeSubcontractMoneyInput('5.000.000,50', { allowZero: false, currency: 'VND' }),
    ).toBe('5000001.00');
    expect(
      normalizeSubcontractMoneyInput('5.000.000,50', { allowZero: false, currency: 'USD' }),
    ).toBe('5000000.50');
    expect(normalizeSubcontractMoneyInput('1,234.56', { allowZero: false, currency: 'USD' })).toBe(
      '1234.56',
    );
    expect(normalizeSubcontractMoneyInput('1000.5', { allowZero: false, currency: 'VND' })).toBe(
      '1001.00',
    );
    expect(normalizeSubcontractMoneyInput('1000.4', { allowZero: false, currency: 'VND' })).toBe(
      '1000.00',
    );
    expect(normalizeSubcontractMoneyInput('1234.56', { allowZero: false, currency: 'USD' })).toBe(
      '1234.56',
    );
    // Ambiguous 3-decimal input is rejected by parseMoneyInput rather than silently scaled
    expect(normalizeSubcontractMoneyInput('1234.565', { allowZero: false, currency: 'USD' })).toBeNull();
    expect(normalizeSubcontractMoneyInput('0', { allowZero: true, currency: 'VND' })).toBe('0.00');
    expect(normalizeSubcontractMoneyInput('0', { allowZero: false, currency: 'VND' })).toBeNull();
    expect(normalizeSubcontractMoneyInput('-100', { allowZero: true, currency: 'VND' })).toBeNull();
    expect(normalizeSubcontractMoneyInput('abc', { allowZero: true, currency: 'USD' })).toBeNull();
    expect(
      normalizeSubcontractMoneyInput(PROJECT_SUBCONTRACT_AMOUNT_MAX, {
        allowZero: false,
        currency: 'USD',
      }),
    ).toBe(PROJECT_SUBCONTRACT_AMOUNT_MAX);
    expect(
      parseSubcontractMoneyInput('100000000000000.00', {
        allowZero: false,
        currency: 'USD',
      }),
    ).toBeNull();
  });

  it('validates retention percent within 0..50 with 2dp precision', () => {
    expect(normalizeSubcontractRetentionPercent('0')).toBe('0.00');
    expect(normalizeSubcontractRetentionPercent('5')).toBe('5.00');
    expect(normalizeSubcontractRetentionPercent('7.5')).toBe('7.50');
    expect(normalizeSubcontractRetentionPercent('50.00')).toBe('50.00');
    expect(parseSubcontractRetentionPercent('50.01')).toBeNull();
    expect(parseSubcontractRetentionPercent('-1')).toBeNull();
    expect(parseSubcontractRetentionPercent('100')).toBeNull();
    expect(parseSubcontractRetentionPercent('')).toBeNull();
  });

  it('computes certificate preview with exact decimal.js retention and net payable', () => {
    const vndAuto = computeSubcontractCertPreview({
      claimedAmount: '30000000',
      certifiedAmount: '30000000',
      retentionPercent: '5.00',
      currency: 'VND',
    });
    expect(vndAuto).toEqual({
      ok: true,
      claimedAmount: '30000000.00',
      certifiedAmount: '30000000.00',
      retentionHeld: '1500000.00',
      netPayable: '28500000.00',
      isZeroNetPayable: false,
      isManualRetention: false,
    });

    // Classic float-drift case in USD: 1234.56 * 7.5% = 92.592 -> 92.59, net = 1141.97
    const usdAuto = computeSubcontractCertPreview({
      claimedAmount: '1500.00',
      certifiedAmount: '1234.56',
      retentionPercent: '7.5',
      currency: 'USD',
    });
    expect(usdAuto).toEqual({
      ok: true,
      claimedAmount: '1500.00',
      certifiedAmount: '1234.56',
      retentionHeld: '92.59',
      netPayable: '1141.97',
      isZeroNetPayable: false,
      isManualRetention: false,
    });

    // VND rounds retention HALF_UP to 0dp: 333333 * 5% = 16666.65 -> 16667, net = 316666
    const vndHalfUp = computeSubcontractCertPreview({
      claimedAmount: '333333',
      retentionPercent: '5.00',
      currency: 'VND',
    });
    expect(vndHalfUp).toEqual({
      ok: true,
      claimedAmount: '333333.00',
      certifiedAmount: '333333.00',
      retentionHeld: '16667.00',
      netPayable: '316666.00',
      isZeroNetPayable: false,
      isManualRetention: false,
    });

    // Explicit retention override equal to certified -> netPayable === 0
    const zeroNet = computeSubcontractCertPreview({
      claimedAmount: '1000000',
      certifiedAmount: '1000000',
      retentionPercent: '5.00',
      explicitRetentionHeld: '1000000',
      currency: 'VND',
    });
    expect(zeroNet).toEqual({
      ok: true,
      claimedAmount: '1000000.00',
      certifiedAmount: '1000000.00',
      retentionHeld: '1000000.00',
      netPayable: '0.00',
      isZeroNetPayable: true,
      isManualRetention: true,
    });

    // Explicit '0' retention override holds 0.00 (manual), whereas empty string auto-computes
    const explicitZeroRetention = computeSubcontractCertPreview({
      claimedAmount: '10000000',
      certifiedAmount: '10000000',
      retentionPercent: '5.00',
      explicitRetentionHeld: '0',
      currency: 'VND',
    });
    expect(explicitZeroRetention).toEqual({
      ok: true,
      claimedAmount: '10000000.00',
      certifiedAmount: '10000000.00',
      retentionHeld: '0.00',
      netPayable: '10000000.00',
      isZeroNetPayable: false,
      isManualRetention: true,
    });

    const emptyAutoRetention = computeSubcontractCertPreview({
      claimedAmount: '10000000',
      certifiedAmount: '10000000',
      retentionPercent: '5.00',
      explicitRetentionHeld: '',
      currency: 'VND',
    });
    expect(emptyAutoRetention).toEqual({
      ok: true,
      claimedAmount: '10000000.00',
      certifiedAmount: '10000000.00',
      retentionHeld: '500000.00',
      netPayable: '9500000.00',
      isZeroNetPayable: false,
      isManualRetention: false,
    });

    // Guardrail rejections
    expect(
      computeSubcontractCertPreview({
        claimedAmount: '0',
        retentionPercent: '5',
        currency: 'VND',
      }),
    ).toEqual({ ok: false, reason: 'invalidClaimed' });

    expect(
      computeSubcontractCertPreview({
        claimedAmount: '1000',
        certifiedAmount: '1001',
        retentionPercent: '5',
        currency: 'VND',
      }),
    ).toEqual({ ok: false, reason: 'certifiedExceedsClaimed' });

    expect(
      computeSubcontractCertPreview({
        claimedAmount: '1000',
        certifiedAmount: '1000',
        retentionPercent: '5',
        explicitRetentionHeld: '1001',
        currency: 'VND',
      }),
    ).toEqual({ ok: false, reason: 'retentionExceedsCertified' });
  });

  it('computes over-contract projection accurately without float drift', () => {
    const within = computeOverContractProjection({
      contractAmount: '50000000.00',
      cumulativeCertified: '30000000.00',
      certCertifiedAmount: '20000000.00',
      currency: 'VND',
    });
    expect(within).toEqual({
      previousCumulative: '30000000.00',
      projectedCumulative: '50000000.00',
      contractAmount: '50000000.00',
      overAmount: '0.00',
      remainingAfterApproval: '0.00',
      projectedPercent: '100.00',
      isOverContract: false,
    });

    const overUsd = computeOverContractProjection({
      contractAmount: '1000.00',
      cumulativeCertified: '999.90',
      certCertifiedAmount: '0.11',
      currency: 'USD',
    });
    expect(overUsd).toEqual({
      previousCumulative: '999.90',
      projectedCumulative: '1000.01',
      contractAmount: '1000.00',
      overAmount: '0.01',
      remainingAfterApproval: '-0.01',
      projectedPercent: '100.00',
      isOverContract: true,
    });
  });

  it('formats progress bar, negative remaining, and currency display helpers', () => {
    expect(subcontractProgressBarPct('-5.00')).toBe('0');
    expect(subcontractProgressBarPct('45.67')).toBe('45.7');
    expect(subcontractProgressBarPct('125.00')).toBe('100');
    expect(subcontractProgressBarPct('bad')).toBe('0');

    expect(isSubcontractRemainingNegative('-1.00')).toBe(true);
    expect(isSubcontractRemainingNegative('0.00')).toBe(false);
    expect(isSubcontractRemainingNegative('100.00')).toBe(false);

    const fmt = (val: string | null | undefined, cur?: string) => `${val ?? ''} ${cur ?? ''}`.trim();
    expect(formatSubcontractAmount('50000000.00', 'VND', fmt)).toBe('50000000 VND');
    expect(formatSubcontractAmount('1234.50', 'USD', fmt)).toBe('1234.50 USD');
    expect(formatSubcontractAmount(null, 'VND', fmt)).toBe('');

    expect(toInputAmountString('50000000.00', 'VND')).toBe('50000000');
    expect(toInputAmountString('1234.50', 'USD')).toBe('1234.50');
  });

  it('resolves project currency and badge variants', () => {
    expect(resolveSubcontractProjectCurrency('VND')).toBe('VND');
    expect(resolveSubcontractProjectCurrency('USD')).toBe('USD');
    expect(resolveSubcontractProjectCurrency(null)).toBe('VND');
    expect(resolveSubcontractProjectCurrency(undefined)).toBe('VND');
    expect(resolveSubcontractProjectCurrency('EUR')).toBeNull();

    expect(subcontractStatusBadgeVariant('draft')).toBe('outline');
    expect(subcontractStatusBadgeVariant('active')).toBe('brand');
    expect(subcontractStatusBadgeVariant('completed')).toBe('success');
    expect(subcontractStatusBadgeVariant('terminated')).toBe('destructive');

    expect(subcontractCertStatusBadgeVariant('draft')).toBe('outline');
    expect(subcontractCertStatusBadgeVariant('submitted')).toBe('warning');
    expect(subcontractCertStatusBadgeVariant('approved')).toBe('success');
    expect(subcontractCertStatusBadgeVariant('rejected')).toBe('destructive');
  });
});

describe('project-subcontracts RBAC, archived gating, error codes & request fence', () => {
  it('enforces manager-only RBAC and archived read-only rules', () => {
    expect(canAccessSubcontractsTab(true)).toBe(true);
    expect(canAccessSubcontractsTab(false)).toBe(false);

    expect(canMutateSubcontracts(true, 'active')).toBe(true);
    expect(canMutateSubcontracts(true, 'on_hold')).toBe(true);
    expect(canMutateSubcontracts(true, 'done')).toBe(true);
    expect(canMutateSubcontracts(true, 'archived')).toBe(false);
    expect(canMutateSubcontracts(false, 'active')).toBe(false);

    expect(canCreateCertForSubcontract({ status: 'active' }, true)).toBe(true);
    expect(canCreateCertForSubcontract({ status: 'completed' }, true)).toBe(true);
    expect(canCreateCertForSubcontract({ status: 'draft' }, true)).toBe(false);
    expect(canCreateCertForSubcontract({ status: 'terminated' }, true)).toBe(false);
    expect(canCreateCertForSubcontract({ status: 'active' }, false)).toBe(false);

    expect(canEditSubcontractCert({ status: 'draft' }, true)).toBe(true);
    expect(canEditSubcontractCert({ status: 'submitted' }, true)).toBe(true);
    expect(canEditSubcontractCert({ status: 'approved' }, true)).toBe(false);
    expect(canEditSubcontractCert({ status: 'rejected' }, true)).toBe(false);

    expect(
      canApproveSubcontractCert({ status: 'submitted', expenseId: null }, { status: 'active' }, true),
    ).toBe(true);
    expect(
      canApproveSubcontractCert({ status: 'approved', expenseId: null }, { status: 'active' }, true),
    ).toBe(false);
    expect(
      canApproveSubcontractCert({ status: 'submitted', expenseId: 'exp-1' }, { status: 'active' }, true),
    ).toBe(false);
    expect(
      canApproveSubcontractCert({ status: 'submitted', expenseId: null }, { status: 'draft' }, true),
    ).toBe(false);

    expect(canRejectSubcontractCert({ status: 'submitted', expenseId: null }, true)).toBe(true);
    expect(canRejectSubcontractCert({ status: 'approved', expenseId: null }, true)).toBe(false);

    expect(canDeleteSubcontractCert({ status: 'draft', expenseId: null }, true)).toBe(true);
    expect(canDeleteSubcontractCert({ status: 'rejected', expenseId: null }, true)).toBe(true);
    expect(canDeleteSubcontractCert({ status: 'approved', expenseId: null }, true)).toBe(false);
    expect(canDeleteSubcontractCert({ status: 'draft', expenseId: 'exp-1' }, true)).toBe(false);

    expect(canDeleteSubcontractPackage({ approvedCertCount: 0 }, true)).toBe(true);
    expect(canDeleteSubcontractPackage({ approvedCertCount: 1 }, true)).toBe(false);
    expect(canDeleteSubcontractPackage({ approvedCertCount: 0 }, false)).toBe(false);
  });

  it('extracts domain error codes and detects optimistic concurrency stale errors', () => {
    expect(extractSubcontractErrorCode({ data: { code: 'PROJECT_SUBCONTRACT_STALE' } })).toBe(
      'PROJECT_SUBCONTRACT_STALE',
    );
    expect(extractSubcontractErrorCode({ code: 'PROJECT_SUBCONTRACT_CERT_STALE' })).toBe(
      'PROJECT_SUBCONTRACT_CERT_STALE',
    );
    expect(extractSubcontractErrorCode(null)).toBeNull();
    expect(isSubcontractStaleError({ data: { code: 'PROJECT_SUBCONTRACT_STALE' } })).toBe(true);
    expect(isSubcontractStaleError({ data: { code: 'PROJECT_SUBCONTRACT_CERT_STALE' } })).toBe(true);
    expect(isSubcontractStaleError({ data: { code: 'PROJECT_SUBCONTRACT_HAS_APPROVED_CERTS' } })).toBe(
      false,
    );
  });

  it('fences stale async tokens cleanly on switch/filter/invalidate', () => {
    const fence = createRequestFence();
    expect(fence.current()).toBe(0);
    const t1 = fence.next();
    expect(t1).toBe(1);
    expect(fence.isCurrent(t1)).toBe(true);
    const t2 = fence.next();
    expect(t2).toBe(2);
    expect(fence.isCurrent(t1)).toBe(false);
    expect(fence.isCurrent(t2)).toBe(true);
    fence.invalidate();
    expect(fence.isCurrent(t2)).toBe(false);
  });

  it('parses subcontracts view query param', () => {
    expect(parseProjectViewParam('subcontracts')).toBe('subcontracts');
    expect(parseProjectViewParam('site_logs')).toBe('site_logs');
    expect(parseProjectViewParam('unknown')).toBeUndefined();
  });
});

describe('project-subcontracts typed oRPC wrappers (all 10 endpoints)', () => {
  it('invokes all 10 RPC methods and injects idempotencyKey on every mutation', async () => {
    const pkg = sampleSubcontract();
    const cert = sampleCert();
    const summary = sampleSummary();

    const listRes: ProjectSubcontractListResult = {
      projectId: PROJECT_ID,
      items: [pkg],
      nextCursor: null,
      summary,
      canManage: true,
    };
    const detailRes: ProjectSubcontractDetail = {
      subcontract: pkg,
      certs: [cert],
      budgetLine: null,
      canManage: true,
    };
    const summaryRes: ProjectSubcontractSummaryResult = { summary, canManage: true };
    const mutateRes: ProjectSubcontractMutateResult = { subcontract: pkg, summary };
    const deleteRes: ProjectSubcontractDeleteResult = {
      projectId: PROJECT_ID,
      subcontractId: SUB_ID,
      deleted: true,
      summary,
    };
    const certMutateRes: ProjectSubcontractCertMutateResult = {
      cert,
      subcontract: pkg,
      summary,
    };
    const certDecideRes: ProjectSubcontractCertDecideResult = {
      cert: { ...cert, status: 'approved' },
      subcontract: pkg,
      summary,
      expenseId: '01900000-0000-7000-8000-000000040b99',
      marginSummary: null,
    };
    const certDeleteRes: ProjectSubcontractCertDeleteResult = {
      projectId: PROJECT_ID,
      subcontractId: SUB_ID,
      certId: CERT_ID,
      deleted: true,
      subcontract: pkg,
      summary,
    };

    const rpc: ProjectSubcontractsRpcClient = {
      list: vi.fn(async () => listRes),
      get: vi.fn(async () => detailRes),
      summary: vi.fn(async () => summaryRes),
      create: vi.fn(async () => mutateRes),
      update: vi.fn(async () => mutateRes),
      delete: vi.fn(async () => deleteRes),
      createCert: vi.fn(async () => certMutateRes),
      updateCert: vi.fn(async () => certMutateRes),
      decideCert: vi.fn(async () => certDecideRes),
      deleteCert: vi.fn(async () => certDeleteRes),
    };

    expect(await listProjectSubcontracts({ projectId: PROJECT_ID, limit: 25 }, rpc)).toBe(listRes);
    expect(
      await getProjectSubcontract({ projectId: PROJECT_ID, subcontractId: SUB_ID }, rpc),
    ).toBe(detailRes);
    expect(await getProjectSubcontractSummary({ projectId: PROJECT_ID }, rpc)).toBe(summaryRes);

    await createProjectSubcontract(
      {
        projectId: PROJECT_ID,
        vendorName: 'Nhà thầu A',
        title: 'Gói thầu 1',
        contractAmount: '50000000.00',
        currency: 'VND',
        retentionPercent: '5.00',
        status: 'active',
      },
      rpc,
    );
    expect(rpc.create).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: PROJECT_ID,
        idempotencyKey: expect.any(String),
      }),
    );

    await updateProjectSubcontract(
      {
        projectId: PROJECT_ID,
        subcontractId: SUB_ID,
        title: 'Gói thầu 1B',
        expectedUpdatedAt: pkg.updatedAt,
      },
      rpc,
    );
    expect(rpc.update).toHaveBeenCalledWith(
      expect.objectContaining({
        subcontractId: SUB_ID,
        expectedUpdatedAt: pkg.updatedAt,
        idempotencyKey: expect.any(String),
      }),
    );

    await deleteProjectSubcontract({ projectId: PROJECT_ID, subcontractId: SUB_ID }, rpc);
    expect(rpc.delete).toHaveBeenCalledWith(
      expect.objectContaining({
        subcontractId: SUB_ID,
        idempotencyKey: expect.any(String),
      }),
    );

    await createProjectSubcontractCert(
      {
        projectId: PROJECT_ID,
        subcontractId: SUB_ID,
        claimedAmount: '10000000.00',
        certifiedAmount: '10000000.00',
        status: 'submitted',
      },
      rpc,
    );
    expect(rpc.createCert).toHaveBeenCalledWith(
      expect.objectContaining({
        subcontractId: SUB_ID,
        idempotencyKey: expect.any(String),
      }),
    );

    await updateProjectSubcontractCert(
      {
        projectId: PROJECT_ID,
        subcontractId: SUB_ID,
        certId: CERT_ID,
        workSummary: 'Cập nhật khối lượng',
        expectedUpdatedAt: cert.updatedAt,
      },
      rpc,
    );
    expect(rpc.updateCert).toHaveBeenCalledWith(
      expect.objectContaining({
        certId: CERT_ID,
        expectedUpdatedAt: cert.updatedAt,
        idempotencyKey: expect.any(String),
      }),
    );

    await decideProjectSubcontractCert(
      {
        projectId: PROJECT_ID,
        subcontractId: SUB_ID,
        certId: CERT_ID,
        decision: 'approve',
        recordExpense: true,
        allowOverContract: false,
        expectedUpdatedAt: cert.updatedAt,
        expectedSubcontractUpdatedAt: pkg.updatedAt,
      },
      rpc,
    );
    expect(rpc.decideCert).toHaveBeenCalledWith(
      expect.objectContaining({
        decision: 'approve',
        recordExpense: true,
        expectedUpdatedAt: cert.updatedAt,
        expectedSubcontractUpdatedAt: pkg.updatedAt,
        idempotencyKey: expect.any(String),
      }),
    );

    await deleteProjectSubcontractCert(
      { projectId: PROJECT_ID, subcontractId: SUB_ID, certId: CERT_ID },
      rpc,
    );
    expect(rpc.deleteCert).toHaveBeenCalledWith(
      expect.objectContaining({
        certId: CERT_ID,
        idempotencyKey: expect.any(String),
      }),
    );
  });
});

describe('project-subcontracts VI/EN i18n parity and UI hygiene', () => {
  it('maintains 1:1 VI/EN keys, zero em/en dashes, and zero coworker-chat phrases', () => {
    expect(viMessages.projects.detail.viewSubcontracts).toBeTruthy();
    expect(en.projects.detail.viewSubcontracts).toBeTruthy();

    const viFlat = flattenStrings(viMessages.projects.subcontracts);
    const enFlat = flattenStrings(en.projects.subcontracts);
    expect(Object.keys(viFlat).sort()).toEqual(Object.keys(enFlat).sort());
    expect(Object.keys(viFlat).length).toBeGreaterThan(80);

    const forbiddenChat = /\b(?:Hỏi|Ask)\s+(?:Vy|Ly|Uy|Dy|My|Ty|Hy)\b/i;
    for (const [key, value] of [...Object.entries(viFlat), ...Object.entries(enFlat)]) {
      expect(value.trim().length, `empty i18n string for ${key}`).toBeGreaterThan(0);
      expect(value, `em/en dash found in ${key}`).not.toMatch(/[\u2014\u2013]/);
      expect(value, `forbidden coworker chat copy in ${key}`).not.toMatch(forbiddenChat);
    }
  });

  it('uses no uppercase utility class or em dashes in project-subcontracts-panel.tsx', () => {
    const source = readFileSync(
      resolve(HERE, '../src/components/projects/project-subcontracts-panel.tsx'),
      'utf8',
    );
    expect(source).not.toMatch(/\buppercase\b/);
    expect(source).not.toContain('\u2014');
    expect(source).toContain('SPDX-License-Identifier: AGPL-3.0-only');
  });
});
