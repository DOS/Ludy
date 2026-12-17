// SPDX-License-Identifier: AGPL-3.0-only
// Biometric gate, AppState/tab-leave/org-switch/lock query purge, decimal-string math,
// receipt actions, deterministic AI-off fallback, zero SecureStore/chatbot copy, and
// @ludy/kernel-contract Zod sync tests for mobile HRM Payslips S33-3 (issue #9481).

import type { LudyClient } from '@ludy/client';
import { QueryClient } from '@tanstack/react-query';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { createTranslator } from '../src/i18n.ts';
import { HR_PAYSLIPS_MESSAGES_EN, HR_PAYSLIPS_MESSAGES_VI } from '../src/screens/hr/i18n-payslips.ts';
import {
  createPayslipGate,
  HR_HUB_QUERY_PREFIX,
  HR_PAYSLIPS_QUERY_PREFIX,
  purgePayslipQueries,
} from '../src/screens/hr/payslip-gate.ts';
import {
  confirmHrPayslipReceipt,
  disputeHrPayslipReceipt,
  explainHrSelfPayslip,
  explainHrSelfPayslipVariance,
  loadHrSelfHub,
  loadHrSelfHubAiStatus,
  loadHrSelfPayslipDetail,
  loadHrSelfPayslipReceipts,
  loadHrSelfPayslipsList,
  markHrPayslipViewed,
} from '../src/screens/hr/payslips-actions.ts';
import {
  buildDeterministicPayslipSummary,
  buildDeterministicVarianceFallback,
  buildPayslipDisputeInput,
  buildPayslipExplainInput,
  buildPayslipGetInput,
  buildPayslipReceiptRefInput,
  buildPayslipReceiptsListInput,
  buildPayslipsListInput,
  buildSelfHubReadInput,
  buildTaxYearChoices,
  buildVarianceExplainInput,
  classifyPayslipActionError,
  deltaTone,
  extractExpenseReimbursement,
  extractPayslipBreakdownView,
  formatSignedPercent,
  formatSignedVndDelta,
  HR_PAYSLIP_DISPUTE_REASON_MAX,
  payslipFailureMessageKey,
  roundDecimalStringToInteger,
  splitBonusAndRetroPayStrings,
  VARIANCE_COMPONENT_ROWS,
  varianceDriverMessageKey,
  type HrPayslipDetail,
  type HrSelfHubReadResult,
  type HrSelfPayslipReceipt,
  type HrSelfPayslipSummary,
  type HrSelfPayslipVariance,
  type HrSelfPayslipVarianceExplainResult,
} from '../src/screens/hr/payslips-model.ts';

interface SafeParseResult {
  success: boolean;
  error?: unknown;
}

interface ContractSchema {
  safeParse: (value: unknown) => SafeParseResult;
}

interface HrContractExports {
  zHrPayslipRef: ContractSchema;
  zHrSelfPayslipsList: ContractSchema;
  zHrSelfPayslipReceiptList: ContractSchema;
  zHrSelfPayslipReceiptRef: ContractSchema;
  zHrSelfPayslipDispute: ContractSchema;
  zHrCoworkerPayslipAsk: ContractSchema;
  zHrSelfHubReadInput: ContractSchema;
  zHrSelfPayslipVarianceExplainInput: ContractSchema;
}

const MOBILE_ROOT = join(import.meta.dirname, '..');
const REPO_ROOT = join(MOBILE_ROOT, '..', '..');

const LINE_ID = '00000000-0000-4000-8000-000000000101';
const LINE_PREV_ID = '00000000-0000-4000-8000-000000000102';
const RUN_ID = '00000000-0000-4000-8000-000000000201';
const RUN_PREV_ID = '00000000-0000-4000-8000-000000000202';
const RECEIPT_ID = '00000000-0000-4000-8000-000000000301';

interface PackageManifest {
  exports?: Record<string, string | { default?: string; import?: string }>;
  main?: string;
}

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

async function loadHrContract(): Promise<HrContractExports> {
  const url = resolvePackageEntry('packages/kernel-contract');
  return (await import(/* @vite-ignore */ url)) as HrContractExports;
}

function makePayslipSummary(overrides: Partial<HrSelfPayslipSummary> = {}): HrSelfPayslipSummary {
  return {
    lineId: LINE_ID,
    runId: RUN_ID,
    month: '2026-12',
    status: 'approved',
    gross: '25000000',
    net: '21500000',
    approvedAt: '2026-12-16T08:00:00.000Z',
    ...overrides,
  };
}

function makePayslipDetail(overrides: Partial<HrPayslipDetail> = {}): HrPayslipDetail {
  return {
    lineId: LINE_ID,
    runId: RUN_ID,
    month: '2026-12',
    status: 'approved',
    employerName: 'Cong ty TNHH Ludy',
    employeeName: 'Nguyen Van An',
    figures: {
      gross: '25000000',
      employeeInsurance: '2100000',
      employerInsurance: '4300000',
      unionFee: '200000',
      taxableIncome: '22000000',
      pit: '700000',
      net: '21500000',
      employerCost: '29500000',
    },
    breakdown: {
      pay: {
        baseWage: '20000000',
        allowances: [{ label: 'Phu cap an trua', paid: '730000' }],
        otherRegularPay: '0',
        unpaidReduction: '0',
        sicknessBhxhReduction: '0',
        maternityBhxhReduction: '0',
        overtime: [{ dayKind: 'normal_day', hours: '4', pay: '770000' }],
        nightWork: { hours: '2', pay: '500000' },
        bonus: '2000000',
        retroPay: '1000000',
        kpiCommission: '0',
        expenseReimbursement: '500000',
      },
      insurance: {
        suspended: null,
        funds: [
          { fund: 'retirement_death', employee: '1600000' },
          { fund: 'health', employee: '300000' },
          { fund: 'unemployment', employee: '200000' },
        ],
        unionFee: '200000',
      },
      tax: {
        mode: 'progressive',
        dependentsCounted: 1,
      },
      deductions: {
        advance: '1000000',
        damage: '0',
        other: '0',
        total: '1000000',
      },
    },
    inputs: {},
    ...overrides,
  };
}

function makeReceipt(overrides: Partial<HrSelfPayslipReceipt> = {}): HrSelfPayslipReceipt {
  return {
    id: RECEIPT_ID,
    runId: RUN_ID,
    lineId: LINE_ID,
    month: '2026-12',
    status: 'published',
    publishedAt: '2026-12-16T09:00:00.000Z',
    viewedAt: null,
    confirmedAt: null,
    disputedAt: null,
    disputeReason: null,
    resolvedAt: null,
    resolutionNote: null,
    ...overrides,
  };
}

function makeVariance(overrides: Partial<HrSelfPayslipVariance> = {}): HrSelfPayslipVariance {
  return {
    hasComparison: true,
    current: {
      lineId: LINE_ID,
      runId: RUN_ID,
      month: '2026-12',
      gross: '25000000',
      baseWage: '20000000',
      allowances: '730000',
      overtimeAndNight: '1270000',
      bonusAndRetro: '3000000',
      employeeInsurance: '2100000',
      pit: '700000',
      deductions: '1000000',
      expenseReimbursement: '500000',
      net: '21500000',
    },
    previous: {
      lineId: LINE_PREV_ID,
      runId: RUN_PREV_ID,
      month: '2026-11',
      gross: '22000000',
      baseWage: '20000000',
      allowances: '730000',
      overtimeAndNight: '1270000',
      bonusAndRetro: '0',
      employeeInsurance: '2100000',
      pit: '400000',
      deductions: '0',
      expenseReimbursement: '0',
      net: '19500000',
    },
    deltas: {
      gross: '3000000',
      baseWage: '0',
      allowances: '0',
      overtimeAndNight: '0',
      bonusAndRetro: '3000000',
      employeeInsurance: '0',
      pit: '300000',
      deductions: '1000000',
      expenseReimbursement: '500000',
      net: '2000000',
    },
    direction: 'up',
    netChangePct: '10.26',
    grossChangePct: '13.64',
    drivers: ['bonus_retro_changed', 'pit_changed', 'deduction_changed', 'reimbursement_changed'],
    unconfirmedCount: 1,
    disputedCount: 0,
    ...overrides,
  };
}

function makeHubReadResult(overrides: Partial<HrSelfHubReadResult> = {}): HrSelfHubReadResult {
  return {
    linked: true,
    taxYear: 2026,
    asOf: '2026-12-17',
    payslipVariance: makeVariance(),
    pitSummary: {
      taxYear: 2026,
      approvedMonthsCount: 12,
      grossYtd: '280000000',
      employeeInsuranceYtd: '25200000',
      taxableIncomeYtd: '240000000',
      pitWithheldYtd: '7200000',
      netYtd: '247600000',
      eligibilityStatus: 'eligible',
      authorizationStatus: 'authorized',
      singleIncomeAttested: true,
      continuous12m: true,
      certificate03Issued: true,
      certificate03Ref: 'CT-2026-009',
      electronicCertificateNote: 'Chung tu 03/TNCN dien tu theo ND 70/2025/ND-CP.',
      notSentNotice: 'Chua gui co quan thue.',
    },
    onboardingProfile: null,
    readiness: {
      scorePct: 100,
      pendingActionCount: 0,
      actionItems: [],
    },
    ...overrides,
  };
}

describe('Biometric payslip gate and QueryClient memory purge', () => {
  it('starts locked, requires fresh biometric confirmation, and deduplicates concurrent prompts', async () => {
    let calls = 0;
    let resolveAuth: (ok: boolean) => void = () => undefined;
    const qc = new QueryClient();
    const gate = createPayslipGate({
      authenticate: () => {
        calls += 1;
        return new Promise<boolean>((resolve) => {
          resolveAuth = resolve;
        });
      },
      purgeQueries: () => purgePayslipQueries(qc),
      isScopeActive: () => true,
    });

    expect(gate.snapshot()).toEqual({
      status: 'locked',
      scopeKey: null,
      lockReason: 'initial',
      lastError: null,
    });

    const p1 = gate.unlock('https://api.example.test:acme:u1', 'Unlock payslips');
    const p2 = gate.unlock('https://api.example.test:acme:u1', 'Unlock payslips');
    expect(gate.snapshot().status).toBe('unlocking');
    expect(calls).toBe(1);

    resolveAuth(true);
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1).toEqual({ ok: true });
    expect(r2).toEqual({ ok: true });
    expect(gate.snapshot().status).toBe('unlocked');
    expect(gate.snapshot().scopeKey).toBe('https://api.example.test:acme:u1');
  });

  it('stays locked on biometric cancel/error and preempts in-flight unlock on background lock', async () => {
    const qc = new QueryClient();
    const cancelledGate = createPayslipGate({
      authenticate: async () => false,
      purgeQueries: () => purgePayslipQueries(qc),
    });
    expect(await cancelledGate.unlock('s1', 'Prompt')).toEqual({
      ok: false,
      reason: 'biometric-cancelled',
    });
    expect(cancelledGate.snapshot()).toMatchObject({
      status: 'locked',
      lastError: 'biometric-cancelled',
    });

    const errorGate = createPayslipGate({
      authenticate: async () => Promise.reject(new Error('sensor-failed')),
      purgeQueries: () => purgePayslipQueries(qc),
    });
    expect(await errorGate.unlock('s1', 'Prompt')).toEqual({
      ok: false,
      reason: 'biometric-error',
    });
    expect(errorGate.snapshot()).toMatchObject({
      status: 'locked',
      lastError: 'biometric-error',
    });

    const noLockAuth = vi.fn(async () => true);
    const noLockGate = createPayslipGate({
      authenticate: noLockAuth,
      level: async () => 'none',
      purgeQueries: () => purgePayslipQueries(qc),
    });
    expect(await noLockGate.unlock('s1', 'Prompt')).toEqual({
      ok: false,
      reason: 'no-device-lock',
    });
    expect(noLockAuth).not.toHaveBeenCalled();
    expect(noLockGate.snapshot()).toMatchObject({
      status: 'locked',
      lastError: 'no-device-lock',
    });

    const resolvers: Array<(ok: boolean) => void> = [];
    const preemptedGate = createPayslipGate({
      authenticate: () =>
        new Promise<boolean>((resolve) => {
          resolvers.push(resolve);
        }),
      purgeQueries: () => purgePayslipQueries(qc),
    });
    const pending = preemptedGate.unlock('s1', 'Prompt');
    // iOS Face ID modal transitions AppState to 'inactive' while unlocking: must NOT self-preempt.
    preemptedGate.syncContext({
      scopeKey: 's1',
      isActiveTab: true,
      isAppActive: false,
      isBackgrounded: false,
      isSessionActive: true,
    });
    expect(preemptedGate.snapshot().status).toBe('unlocking');
    // Switching to another org while unlocking preempts the first scope prompt.
    const pendingOther = preemptedGate.unlock('s2', 'Prompt');
    resolvers[0]?.(true);
    resolvers[1]?.(true);
    expect(await pending).toEqual({ ok: false, reason: 'preempted' });
    expect(await pendingOther).toEqual({ ok: true });

    let finishBgPrompt: (ok: boolean) => void = () => undefined;
    const bgGate = createPayslipGate({
      authenticate: () =>
        new Promise<boolean>((resolve) => {
          finishBgPrompt = resolve;
        }),
      purgeQueries: () => purgePayslipQueries(qc),
    });
    const pendingBg = bgGate.unlock('s1', 'Prompt');
    bgGate.syncContext({
      scopeKey: 's1',
      isActiveTab: true,
      isAppActive: false,
      isBackgrounded: true,
      isSessionActive: true,
    });
    finishBgPrompt(true);
    expect(await pendingBg).toEqual({ ok: false, reason: 'preempted' });
    expect(bgGate.snapshot().status).toBe('locked');
  });

  it('auto-locks and purges only hr.payslips and hr.hub queries on AppState/tab-leave/org-switch/hide/session-lock', async () => {
    const qc = new QueryClient();
    const seedSensitiveCache = () => {
      qc.setQueryData([...HR_PAYSLIPS_QUERY_PREFIX, 'list', 's1'], [makePayslipSummary()]);
      qc.setQueryData([...HR_PAYSLIPS_QUERY_PREFIX, 'detail', 's1', LINE_ID], makePayslipDetail());
      qc.setQueryData([...HR_HUB_QUERY_PREFIX, 'read', 's1', 2026], makeHubReadResult());
      qc.setQueryData(['approvals', 'list'], [{ id: 'keep-me' }]);
    };

    const gate = createPayslipGate({
      authenticate: async () => true,
      purgeQueries: () => purgePayslipQueries(qc),
      isScopeActive: () => true,
    });

    await gate.unlock('s1', 'Prompt');
    seedSensitiveCache();
    gate.syncContext({
      scopeKey: 's1',
      isActiveTab: true,
      isAppActive: false,
      isSessionActive: true,
    });
    expect(gate.snapshot()).toMatchObject({ status: 'locked', lockReason: 'app-background' });
    expect(qc.getQueryData([...HR_PAYSLIPS_QUERY_PREFIX, 'list', 's1'])).toBeUndefined();
    expect(qc.getQueryData([...HR_PAYSLIPS_QUERY_PREFIX, 'detail', 's1', LINE_ID])).toBeUndefined();
    expect(qc.getQueryData([...HR_HUB_QUERY_PREFIX, 'read', 's1', 2026])).toBeUndefined();
    expect(qc.getQueryData(['approvals', 'list'])).toEqual([{ id: 'keep-me' }]);

    await gate.unlock('s1', 'Prompt');
    seedSensitiveCache();
    gate.syncContext({
      scopeKey: 's1',
      isActiveTab: false,
      isAppActive: true,
      isSessionActive: true,
    });
    expect(gate.snapshot()).toMatchObject({ status: 'locked', lockReason: 'tab-leave' });
    expect(qc.getQueryData([...HR_PAYSLIPS_QUERY_PREFIX, 'list', 's1'])).toBeUndefined();
    expect(qc.getQueryData([...HR_HUB_QUERY_PREFIX, 'read', 's1', 2026])).toBeUndefined();

    await gate.unlock('s1', 'Prompt');
    seedSensitiveCache();
    gate.syncContext({
      scopeKey: 's2',
      isActiveTab: true,
      isAppActive: true,
      isSessionActive: true,
    });
    expect(gate.snapshot()).toMatchObject({ status: 'locked', lockReason: 'org-switch' });
    expect(qc.getQueryData([...HR_PAYSLIPS_QUERY_PREFIX, 'list', 's1'])).toBeUndefined();

    await gate.unlock('s2', 'Prompt');
    seedSensitiveCache();
    gate.syncContext({
      scopeKey: 's2',
      isActiveTab: true,
      isAppActive: true,
      isSessionActive: false,
    });
    expect(gate.snapshot()).toMatchObject({ status: 'locked', lockReason: 'session-inactive' });
    expect(qc.getQueryData([...HR_HUB_QUERY_PREFIX, 'read', 's1', 2026])).toBeUndefined();

    await gate.unlock('s2', 'Prompt');
    seedSensitiveCache();
    gate.lock('user-hide');
    expect(gate.snapshot()).toMatchObject({ status: 'locked', lockReason: 'user-hide' });
    expect(qc.getQueryData([...HR_PAYSLIPS_QUERY_PREFIX, 'list', 's1'])).toBeUndefined();
    expect(qc.getQueryData(['approvals', 'list'])).toEqual([{ id: 'keep-me' }]);

    const blockedGate = createPayslipGate({
      authenticate: async () => true,
      purgeQueries: () => purgePayslipQueries(qc),
      isScopeActive: () => false,
    });
    expect(await blockedGate.unlock('s1', 'Prompt')).toEqual({
      ok: false,
      reason: 'scope-inactive',
    });
  });
});

describe('Decimal-string math, retro/reimbursement parsing, and deterministic AI-off fallback', () => {
  it('formats signed VND deltas, percentages, and integer rounding via BigInt without JS floats', () => {
    expect(roundDecimalStringToInteger('123456.5')).toBe('123457');
    expect(roundDecimalStringToInteger('123456.49')).toBe('123456');
    expect(roundDecimalStringToInteger('-0.4')).toBe('0');

    expect(formatSignedVndDelta('999999999999999', 'vi')).toBe('+999.999.999.999.999 ₫');
    expect(formatSignedVndDelta('-250000', 'en')).toBe('-250,000 ₫');
    expect(formatSignedVndDelta('0.00', 'vi')).toBe('0 ₫');

    expect(formatSignedPercent('10.26', 'vi')).toBe('+10,3%');
    expect(formatSignedPercent('-4.24', 'en')).toBe('-4.2%');
    expect(formatSignedPercent('0', 'vi')).toBe('0,0%');
    expect(formatSignedPercent(null, 'vi')).toBeNull();

    expect(deltaTone('1000', false)).toBe('positive');
    expect(deltaTone('1000', true)).toBe('negative');
    expect(deltaTone('-1000', true)).toBe('positive');
    expect(deltaTone('0', false)).toBe('neutral');
  });

  it('splits explicit and legacy bonus/retro/reimbursement fields and extracts breakdown', () => {
    expect(
      splitBonusAndRetroPayStrings(
        { pay: { bonus: '3000000', kpiCommission: '500000' } },
        { bonus: '1500000', retroPay: '1000000', kpiCommission: '500000' },
      ),
    ).toEqual({
      bonus: '1500000',
      retroPay: '1000000',
      kpiCommission: '500000',
    });

    expect(extractExpenseReimbursement({ pay: {} }, { expenseReimbursement: '345678.8' })).toBe(
      '345679',
    );

    const view = extractPayslipBreakdownView(makePayslipDetail());
    expect(view.baseWage).toBe('20000000');
    expect(view.bonus).toBe('2000000');
    expect(view.retroPay).toBe('1000000');
    expect(view.expenseReimbursement).toBe('500000');
    expect(view.allowances).toEqual([{ label: 'Phu cap an trua', paid: '730000' }]);
    expect(view.overtime).toEqual([{ dayKind: 'normal_day', hours: '4', pay: '770000' }]);
    expect(view.nightWork).toEqual({ hours: '2', pay: '500000' });
    expect(view.insuranceFunds).toHaveLength(3);
    expect(view.deductionAdvance).toBe('1000000');

    const sickDetail = makePayslipDetail({
      breakdown: {
        ...makePayslipDetail().breakdown,
        insurance: { suspended: 'sickness_leave', funds: [], unionFee: '0' },
      },
    });
    expect(extractPayslipBreakdownView(sickDetail).insuranceSuspended).toBe('sickness_leave');

    const maternityDetail = makePayslipDetail({
      breakdown: {
        ...makePayslipDetail().breakdown,
        insurance: { suspended: 'maternity_leave', funds: [], unionFee: '0' },
      },
    });
    expect(extractPayslipBreakdownView(maternityDetail).insuranceSuspended).toBe('maternity_leave');
  });

  it('builds deterministic payslip and variance summaries cleanly in vi and en when AI is off', () => {
    const tVi = createTranslator('vi');
    const tEn = createTranslator('en');
    const detail = makePayslipDetail();

    const slipVi = buildDeterministicPayslipSummary(detail, 'vi', tVi);
    expect(slipVi).toContain('2026-12');
    expect(slipVi).toContain('25.000.000 ₫');
    expect(slipVi).toContain('21.500.000 ₫');
    expect(slipVi).toContain('500.000 ₫');

    const slipEn = buildDeterministicPayslipSummary(detail, 'en', tEn);
    expect(slipEn).toContain('25,000,000 ₫');
    expect(slipEn).toContain('21,500,000 ₫');

    const varianceSummaryVi = buildDeterministicVarianceFallback(makeVariance(), 2026, 'vi', tVi);
    expect(varianceSummaryVi).toContain('2026-12');
    expect(varianceSummaryVi).toContain('2026-11');
    expect(varianceSummaryVi).toContain('+10,3%');

    const firstMonthEn = buildDeterministicVarianceFallback(
      makeVariance({ hasComparison: false, previous: null, deltas: null }),
      2026,
      'en',
      tEn,
    );
    expect(firstMonthEn).toContain('2026-12');
    expect(firstMonthEn).toContain('21,500,000 ₫');

    expect(VARIANCE_COMPONENT_ROWS).toHaveLength(9);
    expect(varianceDriverMessageKey('bonus_retro_changed')).toBe(
      'hr.payslips.variance.drivers.bonus_retro_changed',
    );
    expect(buildTaxYearChoices(new Date('2026-12-17T02:00:00.000Z'))).toEqual([2026, 2025, 2024]);
  });
});

describe('Payslip & Hub RPC actions, gate guards, and error classification', () => {
  it('blocks all payslip and hub RPCs when biometric gate is locked or offline', async () => {
    const list = vi.fn();
    const get = vi.fn();
    const receipts = vi.fn();
    const markViewed = vi.fn();
    const confirm = vi.fn();
    const dispute = vi.fn();
    const explain = vi.fn();
    const hubRead = vi.fn();
    const hubAiStatus = vi.fn();
    const explainVariance = vi.fn();

    const client = {
      hr: {
        self: {
          payslips: { list, get, receipts, markViewed, confirm, dispute, explain },
          hub: { read: hubRead, aiStatus: hubAiStatus, explainVariance },
        },
      },
    } as unknown as LudyClient;

    const lockedDeps = { client, isGateUnlocked: () => false };
    expect(await loadHrSelfPayslipsList(lockedDeps)).toEqual({
      ok: false,
      reason: 'biometric-locked',
    });
    expect(await loadHrSelfPayslipDetail(lockedDeps, LINE_ID)).toEqual({
      ok: false,
      reason: 'biometric-locked',
    });
    expect(await loadHrSelfPayslipReceipts(lockedDeps)).toEqual({
      ok: false,
      reason: 'biometric-locked',
    });
    expect(await markHrPayslipViewed(lockedDeps, RECEIPT_ID)).toEqual({
      ok: false,
      reason: 'biometric-locked',
    });
    expect(await confirmHrPayslipReceipt(lockedDeps, RECEIPT_ID)).toEqual({
      ok: false,
      reason: 'biometric-locked',
    });
    expect(await disputeHrPayslipReceipt(lockedDeps, { receiptId: RECEIPT_ID, reason: 'Check PIT' })).toEqual({
      ok: false,
      reason: 'biometric-locked',
    });
    expect(await explainHrSelfPayslip(lockedDeps, { lineId: LINE_ID, lang: 'vi' })).toEqual({
      ok: false,
      reason: 'biometric-locked',
    });
    expect(await loadHrSelfHub(lockedDeps, 2026)).toEqual({
      ok: false,
      reason: 'biometric-locked',
    });
    expect(await loadHrSelfHubAiStatus(lockedDeps)).toEqual({
      ok: false,
      reason: 'biometric-locked',
    });
    expect(await explainHrSelfPayslipVariance(lockedDeps, { taxYear: 2026, lang: 'vi' })).toEqual({
      ok: false,
      reason: 'biometric-locked',
    });

    const offlineDeps = { client, isOffline: true, isGateUnlocked: () => true };
    expect(await loadHrSelfPayslipsList(offlineDeps)).toEqual({ ok: false, reason: 'offline' });
    expect(await loadHrSelfHub(offlineDeps, 2026)).toEqual({ ok: false, reason: 'offline' });

    for (const fn of [
      list,
      get,
      receipts,
      markViewed,
      confirm,
      dispute,
      explain,
      hubRead,
      hubAiStatus,
      explainVariance,
    ]) {
      expect(fn).not.toHaveBeenCalled();
    }
  });

  it('executes markViewed, confirm, dispute, hub read, and Ly variance explain with MFA/error mapping', async () => {
    const list = vi.fn(async () => [makePayslipSummary()]);
    const get = vi.fn(async () => makePayslipDetail());
    const receipts = vi.fn(async () => [makeReceipt()]);
    const markViewed = vi.fn(async () =>
      makeReceipt({ status: 'viewed', viewedAt: '2026-12-17T02:00:00.000Z' }),
    );
    const confirm = vi.fn(async () =>
      makeReceipt({ status: 'confirmed', confirmedAt: '2026-12-17T02:05:00.000Z' }),
    );
    const dispute = vi.fn(async () =>
      makeReceipt({
        status: 'disputed',
        disputedAt: '2026-12-17T02:10:00.000Z',
        disputeReason: 'Kiem tra lai thue TNCN',
      }),
    );
    const explain = vi.fn(async () => ({ ai: 'off' as const, text: null }));
    const hubRead = vi.fn(async () => makeHubReadResult());
    const hubAiStatus = vi.fn(async () => ({ aiStopped: true, aiBudgetSpent: false }));
    const varianceExplainOut: HrSelfPayslipVarianceExplainResult = {
      ai: 'off',
      tainted: true,
      linked: true,
      taxYear: 2026,
      hasComparison: true,
      currentMonth: '2026-12',
      previousMonth: '2026-11',
      direction: 'up',
      netChangePct: '10.26',
      grossChangePct: '13.64',
      drivers: ['bonus_retro_changed'],
      summary: 'Deterministic summary',
      highlights: ['Bonus / retro changed'],
      nextActions: ['Confirm payslip'],
      deterministicSummary: 'Deterministic summary',
    };
    const explainVariance = vi.fn(async () => varianceExplainOut);
    const onKernelError = vi.fn();

    const client = {
      hr: {
        self: {
          payslips: { list, get, receipts, markViewed, confirm, dispute, explain },
          hub: { read: hubRead, aiStatus: hubAiStatus, explainVariance },
        },
      },
    } as unknown as LudyClient;
    const deps = { client, isGateUnlocked: () => true, onKernelError };

    expect((await loadHrSelfPayslipsList(deps)).ok).toBe(true);
    expect((await loadHrSelfPayslipDetail(deps, LINE_ID)).ok).toBe(true);
    expect((await loadHrSelfPayslipReceipts(deps)).ok).toBe(true);

    const viewed = await markHrPayslipViewed(deps, RECEIPT_ID);
    expect(viewed).toMatchObject({ ok: true, value: { status: 'viewed' } });
    expect(markViewed).toHaveBeenCalledWith({ receiptId: RECEIPT_ID });

    const confirmed = await confirmHrPayslipReceipt(deps, RECEIPT_ID);
    expect(confirmed).toMatchObject({ ok: true, value: { status: 'confirmed' } });
    expect(confirm).toHaveBeenCalledWith({ receiptId: RECEIPT_ID });

    const blankDispute = await disputeHrPayslipReceipt(deps, {
      receiptId: RECEIPT_ID,
      reason: '   ',
    });
    expect(blankDispute).toEqual({ ok: false, reason: 'dispute-reason-required' });
    expect(dispute).not.toHaveBeenCalled();

    const validDispute = await disputeHrPayslipReceipt(deps, {
      receiptId: RECEIPT_ID,
      reason: '  Kiem tra lai thue TNCN  ',
    });
    expect(validDispute).toMatchObject({ ok: true, value: { status: 'disputed' } });
    expect(dispute).toHaveBeenCalledWith({
      receiptId: RECEIPT_ID,
      reason: 'Kiem tra lai thue TNCN',
    });

    expect(await explainHrSelfPayslip(deps, { lineId: LINE_ID, lang: 'vi' })).toEqual({
      ok: true,
      value: { ai: 'off', text: null },
    });
    expect((await loadHrSelfHub(deps, 2026)).ok).toBe(true);
    expect(await loadHrSelfHubAiStatus(deps)).toEqual({
      ok: true,
      value: { aiStopped: true, aiBudgetSpent: false },
    });
    const varExplain = await explainHrSelfPayslipVariance(deps, {
      taxYear: 2026,
      lang: 'vi',
      withAi: true,
    });
    expect(varExplain).toMatchObject({
      ok: true,
      value: { ai: 'off', tainted: true },
    });
    expect(explainVariance).toHaveBeenCalledWith({
      taxYear: 2026,
      lang: 'vi',
      withAi: true,
    });

    list.mockRejectedValueOnce({ code: 'STEP_UP_REQUIRED', status: 403 });
    expect(await loadHrSelfPayslipsList(deps)).toMatchObject({
      ok: false,
      reason: 'kernel-step-up',
    });
    expect(onKernelError).toHaveBeenCalledTimes(1);

    expect(
      classifyPayslipActionError({ code: 'HR_PAYSLIP_RECEIPT_INVALID_STATE', status: 409 }).reason,
    ).toBe('receipt-invalid-state');
    expect(classifyPayslipActionError({ code: 'HR_NO_PAYSLIP', status: 422 }).reason).toBe(
      'no-payslip',
    );
    expect(classifyPayslipActionError({ code: 'RATE_LIMITED', status: 429 }).reason).toBe(
      'rate-limited',
    );
    expect(payslipFailureMessageKey('receipt-invalid-state')).toBe(
      'hr.payslips.error.invalidReceiptState',
    );
    expect(payslipFailureMessageKey('biometric-locked')).toBe(
      'hr.payslips.gate.lockedPlaceholder',
    );
  });
});

describe('Security hygiene, zero SecureStore/chatbot copy, i18n parity, and @ludy/kernel-contract sync', () => {
  it('enforces zero SecureStore, zero em/en dashes, zero chatbot framing, and biometric gate wiring', () => {
    const viewSrc = readFileSync(
      join(MOBILE_ROOT, 'src', 'screens', 'hr', 'HrPayslipsView.tsx'),
      'utf8',
    );
    expect(viewSrc).toContain('deviceLocalAuth');
    expect(viewSrc).toContain('createPayslipGate');
    expect(viewSrc).toContain('purgePayslipQueries');
    expect(viewSrc).toContain('AppState.addEventListener');
    expect(viewSrc).toContain('session.subscribe');
    expect(viewSrc).toContain('session.stepUpMfa');
    expect(viewSrc).toContain('enabled: gateUnlocked');
    expect(viewSrc).toContain('gcTime: 0');
    expect(viewSrc).not.toContain('figures.unionFee');
    expect(viewSrc).toContain("'sickness_leave'");
    expect(viewSrc).toContain("'maternity_leave'");
    expect(viewSrc).toContain('markedViewedRef.current.delete');
    expect(viewSrc).toContain('receiptFeedback.receiptId === activeReceipt.id');
    expect(viewSrc).not.toContain('`-${formatMoney(breakdown.unpaidReduction');

    const workspaceSrc = readFileSync(
      join(MOBILE_ROOT, 'src', 'screens', 'hr', 'HrWorkspaceScreen.tsx'),
      'utf8',
    );
    expect(workspaceSrc).toContain("'payslips'");
    expect(workspaceSrc).toContain('HrPayslipsView');
    expect(workspaceSrc).toContain("isActiveTab && subTab === 'payslips'");
    expect(workspaceSrc).toContain('purgePayslipQueries(qc)');

    const appSrc = readFileSync(join(MOBILE_ROOT, 'src', 'App.tsx'), 'utf8');
    const matches =
      appSrc.match(/queryClient\.removeQueries\(\{\s*queryKey:\s*\['hr'\]\s*\}\)/g) ?? [];
    expect(matches.length).toBeGreaterThanOrEqual(2);

    const codeOf = (text: string): string =>
      text
        .split('\n')
        .filter((line) => !line.trim().startsWith('//'))
        .join('\n');

    const files = [
      'src/screens/hr/payslip-gate.ts',
      'src/screens/hr/payslips-model.ts',
      'src/screens/hr/payslips-actions.ts',
      'src/screens/hr/HrPayslipsView.tsx',
      'src/screens/hr/i18n-payslips.ts',
      'src/screens/hr/HrWorkspaceScreen.tsx',
    ];
    for (const rel of files) {
      const text = readFileSync(join(MOBILE_ROOT, rel), 'utf8');
      const code = codeOf(text);
      expect(text, rel).not.toMatch(/[—–]/);
      expect(code, rel).not.toMatch(
        /SecureStore|expo-secure-store|AsyncStorage|localStorage|sessionStorage|expo-sqlite|MMKV/,
      );
      expect(text, rel).not.toMatch(/assistant|trợ lý|chatbot|Hỏi Ly/i);
    }

    expect(Object.keys(HR_PAYSLIPS_MESSAGES_VI).sort()).toEqual(
      Object.keys(HR_PAYSLIPS_MESSAGES_EN).sort(),
    );
    for (const [key, viVal] of Object.entries(HR_PAYSLIPS_MESSAGES_VI)) {
      const enVal = HR_PAYSLIPS_MESSAGES_EN[key as keyof typeof HR_PAYSLIPS_MESSAGES_VI];
      expect(viVal.trim(), `vi.${key}`).not.toBe('');
      expect(enVal.trim(), `en.${key}`).not.toBe('');
      expect(viVal, `vi.${key}`).not.toMatch(/[—–]/);
      expect(enVal, `en.${key}`).not.toMatch(/[—–]/);
      expect(viVal, `vi.${key}`).not.toMatch(/assistant|trợ lý|chatbot|Hỏi Ly/i);
      expect(enVal, `en.${key}`).not.toMatch(/assistant|trợ lý|chatbot|Hỏi Ly/i);
      expect(viVal.match(/\{\w+\}/g)?.sort() ?? [], `vi.${key}`).toEqual(
        enVal.match(/\{\w+\}/g)?.sort() ?? [],
      );
    }
  });

  it('validates built RPC inputs directly against @ludy/kernel-contract Zod schemas', async () => {
    const contract = await loadHrContract();

    expect(contract.zHrPayslipRef.safeParse(buildPayslipGetInput(` ${LINE_ID} `)).success).toBe(
      true,
    );
    expect(contract.zHrPayslipRef.safeParse(buildPayslipGetInput('not-a-uuid')).success).toBe(
      false,
    );

    const disputeValid = buildPayslipDisputeInput({
      receiptId: ` ${RECEIPT_ID} `,
      reason: '  Kiem tra muc giam tru gia canh  ',
    });
    expect(disputeValid.ok).toBe(true);
    if (disputeValid.ok) {
      expect(contract.zHrSelfPayslipDispute.safeParse(disputeValid.payload).success).toBe(true);
    }
    const maxLenDispute = buildPayslipDisputeInput({
      receiptId: RECEIPT_ID,
      reason: 'a'.repeat(HR_PAYSLIP_DISPUTE_REASON_MAX + 50),
    });
    expect(maxLenDispute.ok).toBe(true);
    if (maxLenDispute.ok) {
      expect(maxLenDispute.payload.reason.length).toBe(HR_PAYSLIP_DISPUTE_REASON_MAX);
      expect(contract.zHrSelfPayslipDispute.safeParse(maxLenDispute.payload).success).toBe(true);
    }
    expect(
      contract.zHrSelfPayslipDispute.safeParse({ receiptId: RECEIPT_ID, reason: '   ' }).success,
    ).toBe(false);

    expect(
      contract.zHrSelfPayslipVarianceExplainInput.safeParse(
        buildVarianceExplainInput({ taxYear: 2026, lang: 'vi', withAi: true }),
      ).success,
    ).toBe(true);
    expect(
      contract.zHrSelfPayslipVarianceExplainInput.safeParse(
        buildVarianceExplainInput({ taxYear: null, lang: 'en', withAi: false }),
      ).success,
    ).toBe(true);

    expect(contract.zHrSelfPayslipsList.safeParse(buildPayslipsListInput(24)).success).toBe(true);
    expect(
      contract.zHrSelfPayslipReceiptList.safeParse(buildPayslipReceiptsListInput(120)).success,
    ).toBe(true);
    expect(
      contract.zHrSelfPayslipReceiptRef.safeParse(buildPayslipReceiptRefInput(RECEIPT_ID)).success,
    ).toBe(true);
    expect(
      contract.zHrCoworkerPayslipAsk.safeParse(
        buildPayslipExplainInput({ lineId: LINE_ID, lang: 'vi' }),
      ).success,
    ).toBe(true);
    expect(contract.zHrSelfHubReadInput.safeParse(buildSelfHubReadInput(2026)).success).toBe(true);
    expect(contract.zHrSelfHubReadInput.safeParse(buildSelfHubReadInput(null)).success).toBe(true);
  });
});
