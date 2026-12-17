// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Mobile Biometric Payroll Close Hub, zero-PII metered Ly pre-disbursement audit,
// MFA-gated Micro-SME VietQR Payout, zero-dependency local ISO/IEC 18004 QR/BMP encoder,
// memory-only cache purge, @ludy/kernel-contract Zod sync, i18n parity, and hygiene (issue #9664).

import type { LudyClient } from '@ludy/client';
import { QueryClient } from '@tanstack/react-query';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { createTranslator } from '../src/i18n.ts';
import { HR_PAYROLL_CLOSE_MESSAGES } from '../src/screens/hr/i18n-payroll-close.ts';
import {
  loadHrPayrollBankFileSummary,
  loadHrPayrollCloseHub,
  loadHrPayrollCloseHubAiStatus,
  loadHrPayrollRunsList,
  loadHrPayrollVietQrList,
  runHrPayrollCloseHubAudit,
} from '../src/screens/hr/payroll-close-actions.ts';
import {
  buildPayrollCloseHubAiStatusInput,
  buildPayrollCloseHubAuditInput,
  buildPayrollCloseHubReadInput,
  buildPayrollRunIdInput,
  buildPayrollRunsListInput,
  buildVietQrShareText,
  canAccessPayrollClose,
  classifyPayrollCloseError,
  createPayrollCloseGate,
  filterVietQrItems,
  formatSignedVndDelta,
  HR_PAYROLL_CLOSE_QUERY_PREFIX,
  HR_PAYROLL_VIETQR_QUERY_PREFIX,
  hrPayrollBankSummaryQueryKey,
  hrPayrollCloseAiStatusQueryKey,
  hrPayrollCloseHubQueryKey,
  hrPayrollRunsQueryKey,
  hrPayrollVietQrQueryKey,
  payrollCloseFailureMessageKey,
  purgePayrollCloseQueries,
  resolvePayrollCloseAuditDisplay,
  resolveSelectedPayrollRun,
  type HrPayrollCloseHubAuditResult,
  type HrPayrollRunSummary,
  type HrPayrollVietQrItem,
} from '../src/screens/hr/payroll-close-model.ts';
import {
  buildVietQrBmpDataUri,
  encodeBytesToBase64,
  encodeUtf8Bytes,
  encodeVietQrMatrix,
  QR_MAX_UTF8_BYTES,
  qrMatrixToBmpBytes,
} from '../src/screens/hr/vietqr-matrix.ts';

interface SafeParseResult {
  success: boolean;
  error?: unknown;
}

interface ContractSchema {
  safeParse: (value: unknown) => SafeParseResult;
}

interface HrPayrollCloseContractExports {
  zHrRunList: ContractSchema;
  zHrPayrollCloseHubReadInput: ContractSchema;
  zHrPayrollCloseHubAiStatusInput: ContractSchema;
  zHrPayrollCloseHubAuditInput: ContractSchema;
  zHrBankFileSummaryQuery: ContractSchema;
  zHrPayrollVietQrQuery: ContractSchema;
}

interface PackageManifest {
  exports?: Record<string, string | { default?: string; import?: string }>;
  main?: string;
}

const MOBILE_ROOT = join(import.meta.dirname, '..');
const REPO_ROOT = join(MOBILE_ROOT, '..', '..');

const RUN_ID = '00000000-0000-4000-8000-000000009664';
const LE_ID = '00000000-0000-4000-8000-000000009665';
const EMP_READY_ID = '00000000-0000-4000-8000-000000009666';
const EMP_SKIP_ID = '00000000-0000-4000-8000-000000009667';

const SAMPLE_VIETQR_PAYLOAD =
  '00020101021238540010A00000072701240006970436011010203040500208QRIBFTTA53037045408150000005802VN62150811LUONG0320266304ABCD';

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

async function loadContract(): Promise<HrPayrollCloseContractExports> {
  return (await import(resolvePackageEntry('packages/kernel-contract'))) as unknown as HrPayrollCloseContractExports;
}

function readUint16LE(buf: Uint8Array, offset: number): number {
  return (buf[offset] ?? 0) | ((buf[offset + 1] ?? 0) << 8);
}

function readUint32LE(buf: Uint8Array, offset: number): number {
  return (
    ((buf[offset] ?? 0) |
      ((buf[offset + 1] ?? 0) << 8) |
      ((buf[offset + 2] ?? 0) << 16) |
      ((buf[offset + 3] ?? 0) << 24)) >>>
    0
  );
}

function assertFinderPattern(modules: boolean[][], top: number, left: number): void {
  for (let dr = 0; dr < 7; dr += 1) {
    for (let dc = 0; dc < 7; dc += 1) {
      const expectedDark =
        dr === 0 || dr === 6 || dc === 0 || dc === 6 || (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4);
      expect(modules[top + dr]?.[left + dc], `finder (${top + dr},${left + dc})`).toBe(expectedDark);
    }
  }
}

describe('Mobile HR Payroll Close Hub & Micro-SME VietQR (#9664)', () => {
  describe('role gating', () => {
    it('allows only owner and admin to access payroll close', () => {
      expect(canAccessPayrollClose('owner')).toBe(true);
      expect(canAccessPayrollClose('admin')).toBe(true);
      expect(canAccessPayrollClose('member')).toBe(false);
      expect(canAccessPayrollClose('viewer')).toBe(false);
    });
  });

  describe('biometric gate & memory-only cache purge', () => {
    it('starts locked, unlocks with biometrics, and purges both payroll-close and payroll-vietqr queries on lock transitions', async () => {
      const qc = new QueryClient();
      const cancelSpy = vi.spyOn(qc, 'cancelQueries');
      const removeSpy = vi.spyOn(qc, 'removeQueries');

      const seedCaches = () => {
        qc.setQueryData(hrPayrollRunsQueryKey('https://ludy.test', 'acme', 'u1'), [{ id: RUN_ID }]);
        qc.setQueryData(hrPayrollCloseHubQueryKey('https://ludy.test', 'acme', 'u1', '2026-12', LE_ID), {
          month: '2026-12',
        });
        qc.setQueryData(hrPayrollCloseAiStatusQueryKey('https://ludy.test', 'acme', 'u1', LE_ID), {
          aiStopped: false,
        });
        qc.setQueryData(hrPayrollBankSummaryQueryKey('https://ludy.test', 'acme', 'u1', RUN_ID), {
          totalPayablePeople: 5,
        });
        qc.setQueryData(hrPayrollVietQrQueryKey('https://ludy.test', 'acme', 'u1', RUN_ID), {
          items: [{ employeeId: EMP_READY_ID, accountNumber: '1020304050' }],
        });
      };

      const gate = createPayrollCloseGate({
        authenticate: vi.fn().mockResolvedValue(true),
        level: vi.fn().mockResolvedValue('biometric'),
        purgeQueries: () => purgePayrollCloseQueries(qc),
        isScopeActive: () => true,
      });

      expect(gate.snapshot().status).toBe('locked');

      const unlocked = await gate.unlock('scope-a', 'Unlock payroll close');
      expect(unlocked).toEqual({ ok: true });
      expect(gate.snapshot()).toMatchObject({ status: 'unlocked', scopeKey: 'scope-a' });

      seedCaches();
      expect(qc.getQueryData(hrPayrollRunsQueryKey('https://ludy.test', 'acme', 'u1'))).toBeDefined();
      expect(qc.getQueryData(hrPayrollVietQrQueryKey('https://ludy.test', 'acme', 'u1', RUN_ID))).toBeDefined();

      // Explicit Hide button locks and purges both prefixes
      gate.lock('user-hide');
      expect(gate.snapshot()).toMatchObject({ status: 'locked', scopeKey: null, lockReason: 'user-hide' });
      expect(cancelSpy).toHaveBeenCalledWith({ queryKey: HR_PAYROLL_CLOSE_QUERY_PREFIX });
      expect(cancelSpy).toHaveBeenCalledWith({ queryKey: HR_PAYROLL_VIETQR_QUERY_PREFIX });
      expect(removeSpy).toHaveBeenCalledWith({ queryKey: HR_PAYROLL_CLOSE_QUERY_PREFIX });
      expect(removeSpy).toHaveBeenCalledWith({ queryKey: HR_PAYROLL_VIETQR_QUERY_PREFIX });
      expect(qc.getQueryData(hrPayrollRunsQueryKey('https://ludy.test', 'acme', 'u1'))).toBeUndefined();
      expect(qc.getQueryData(hrPayrollCloseHubQueryKey('https://ludy.test', 'acme', 'u1', '2026-12', LE_ID))).toBeUndefined();
      expect(qc.getQueryData(hrPayrollBankSummaryQueryKey('https://ludy.test', 'acme', 'u1', RUN_ID))).toBeUndefined();
      expect(qc.getQueryData(hrPayrollVietQrQueryKey('https://ludy.test', 'acme', 'u1', RUN_ID))).toBeUndefined();

      // Re-unlock then trigger pill-switch / tab-leave
      await gate.unlock('scope-a', 'Unlock again');
      seedCaches();
      gate.syncContext({
        scopeKey: 'scope-a',
        isActiveTab: false,
        isAppActive: true,
        isBackgrounded: false,
        isSessionActive: true,
      });
      expect(gate.snapshot()).toMatchObject({ status: 'locked', lockReason: 'tab-leave' });
      expect(qc.getQueryData(hrPayrollVietQrQueryKey('https://ludy.test', 'acme', 'u1', RUN_ID))).toBeUndefined();

      // Re-unlock then trigger app background
      await gate.unlock('scope-a', 'Unlock again');
      seedCaches();
      gate.syncContext({
        scopeKey: 'scope-a',
        isActiveTab: true,
        isAppActive: false,
        isBackgrounded: true,
        isSessionActive: true,
      });
      expect(gate.snapshot()).toMatchObject({ status: 'locked', lockReason: 'app-background' });
      expect(qc.getQueryData(hrPayrollRunsQueryKey('https://ludy.test', 'acme', 'u1'))).toBeUndefined();

      // Re-unlock then trigger org switch
      await gate.unlock('scope-a', 'Unlock again');
      seedCaches();
      gate.syncContext({
        scopeKey: 'scope-b',
        isActiveTab: true,
        isAppActive: true,
        isBackgrounded: false,
        isSessionActive: true,
      });
      expect(gate.snapshot()).toMatchObject({ status: 'locked', lockReason: 'org-switch' });
      expect(qc.getQueryData(hrPayrollVietQrQueryKey('https://ludy.test', 'acme', 'u1', RUN_ID))).toBeUndefined();
    });

    it('handles no-device-lock and cancelled biometric attempts without unlocking', async () => {
      const purge = vi.fn();
      const noLockGate = createPayrollCloseGate({
        authenticate: vi.fn().mockResolvedValue(true),
        level: vi.fn().mockResolvedValue('none'),
        purgeQueries: purge,
      });
      expect(await noLockGate.unlock('scope-a', 'Unlock')).toEqual({
        ok: false,
        reason: 'no-device-lock',
      });
      expect(noLockGate.snapshot()).toMatchObject({
        status: 'locked',
        lastError: 'no-device-lock',
      });

      const cancelGate = createPayrollCloseGate({
        authenticate: vi.fn().mockResolvedValue(false),
        level: vi.fn().mockResolvedValue('biometric'),
        purgeQueries: purge,
      });
      expect(await cancelGate.unlock('scope-a', 'Unlock')).toEqual({
        ok: false,
        reason: 'biometric-cancelled',
      });
      expect(cancelGate.snapshot()).toMatchObject({
        status: 'locked',
        lastError: 'biometric-cancelled',
      });
    });

    it('blocks every RPC action when the biometric gate is locked', async () => {
      const mockRpc = vi.fn();
      const client = {
        hr: {
          payroll: {
            runs: { list: mockRpc },
            closeHub: { read: mockRpc, aiStatus: mockRpc, audit: mockRpc },
            bankFileSummary: mockRpc,
            vietqrList: mockRpc,
          },
        },
      } as unknown as LudyClient;

      const deps = { client, isGateUnlocked: () => false };
      expect(await loadHrPayrollRunsList(deps)).toEqual({ ok: false, reason: 'biometric-locked' });
      expect(await loadHrPayrollCloseHub(deps, { month: '2026-12' })).toEqual({
        ok: false,
        reason: 'biometric-locked',
      });
      expect(await loadHrPayrollCloseHubAiStatus(deps)).toEqual({
        ok: false,
        reason: 'biometric-locked',
      });
      expect(await runHrPayrollCloseHubAudit(deps, { month: '2026-12', lang: 'vi' })).toEqual({
        ok: false,
        reason: 'biometric-locked',
      });
      expect(await loadHrPayrollBankFileSummary(deps, RUN_ID)).toEqual({
        ok: false,
        reason: 'biometric-locked',
      });
      expect(await loadHrPayrollVietQrList(deps, RUN_ID)).toEqual({
        ok: false,
        reason: 'biometric-locked',
      });
      expect(mockRpc).not.toHaveBeenCalled();
    });
  });

  describe('oRPC actions, MFA step-up, and error classification', () => {
    it('invokes exact camelCase @ludy/client paths when unlocked', async () => {
      const runsList = vi.fn().mockResolvedValue([]);
      const closeHubRead = vi.fn().mockResolvedValue({ month: '2026-12' });
      const closeHubAiStatus = vi.fn().mockResolvedValue({ aiStopped: false, aiBudgetSpent: false });
      const closeHubAudit = vi.fn().mockResolvedValue({ ai: 'used', tainted: true });
      const bankFileSummary = vi.fn().mockResolvedValue({ runId: RUN_ID });
      const vietqrList = vi.fn().mockResolvedValue({ runId: RUN_ID, items: [] });

      const client = {
        hr: {
          payroll: {
            runs: { list: runsList },
            closeHub: { read: closeHubRead, aiStatus: closeHubAiStatus, audit: closeHubAudit },
            bankFileSummary,
            vietqrList,
          },
        },
      } as unknown as LudyClient;

      const deps = { client, isGateUnlocked: () => true };
      expect((await loadHrPayrollRunsList(deps, { limit: 12, legalEntityId: LE_ID })).ok).toBe(true);
      expect(runsList).toHaveBeenCalledWith({ limit: 12, legalEntityId: LE_ID });

      expect((await loadHrPayrollCloseHub(deps, { month: '2026-12', legalEntityId: LE_ID })).ok).toBe(true);
      expect(closeHubRead).toHaveBeenCalledWith({ month: '2026-12', legalEntityId: LE_ID });

      expect((await loadHrPayrollCloseHubAiStatus(deps, { legalEntityId: LE_ID })).ok).toBe(true);
      expect(closeHubAiStatus).toHaveBeenCalledWith({ legalEntityId: LE_ID });

      expect(
        (await runHrPayrollCloseHubAudit(deps, { month: '2026-12', legalEntityId: LE_ID, lang: 'vi', withAi: true })).ok,
      ).toBe(true);
      expect(closeHubAudit).toHaveBeenCalledWith({
        month: '2026-12',
        legalEntityId: LE_ID,
        lang: 'vi',
        withAi: true,
      });

      expect((await loadHrPayrollBankFileSummary(deps, RUN_ID)).ok).toBe(true);
      expect(bankFileSummary).toHaveBeenCalledWith({ runId: RUN_ID });

      expect((await loadHrPayrollVietQrList(deps, RUN_ID)).ok).toBe(true);
      expect(vietqrList).toHaveBeenCalledWith({ runId: RUN_ID });
    });

    it('classifies STEP_UP_REQUIRED, HR_RUN_NOT_APPROVED, HR_VIETQR_TOO_MANY_PEOPLE, mismatch, negative, not-found, and forbidden accurately', async () => {
      const tVi = createTranslator('vi');
      const tEn = createTranslator('en');

      expect(classifyPayrollCloseError({ code: 'STEP_UP_REQUIRED', status: 403 }).reason).toBe('kernel-step-up');
      expect(classifyPayrollCloseError({ code: 'MFA_REQUIRED', status: 403 }).reason).toBe('kernel-step-up');
      expect(classifyPayrollCloseError({ code: 'HR_RUN_NOT_APPROVED', status: 409 }).reason).toBe('run-not-approved');
      expect(classifyPayrollCloseError({ code: 'HR_VIETQR_TOO_MANY_PEOPLE', status: 422 }).reason).toBe(
        'vietqr-too-many-people',
      );
      expect(classifyPayrollCloseError({ code: 'HR_BANK_FILE_MISMATCH', status: 422 }).reason).toBe(
        'bank-file-mismatch',
      );
      expect(classifyPayrollCloseError({ code: 'HR_BANK_FILE_NEGATIVE', status: 422 }).reason).toBe(
        'bank-file-negative',
      );
      expect(classifyPayrollCloseError({ code: 'HR_RUN_NOT_FOUND', status: 404 }).reason).toBe('run-not-found');
      expect(classifyPayrollCloseError({ code: 'FORBIDDEN', status: 403 }).reason).toBe('forbidden');
      expect(classifyPayrollCloseError({ code: 'RATE_LIMITED', status: 429 }).reason).toBe('rate-limited');

      // STEP_UP_REQUIRED must NOT sign the user out via onKernelError, whereas 401 UNAUTHENTICATED must.
      const onKernelError = vi.fn();
      const stepUpClient = {
        hr: {
          payroll: {
            vietqrList: vi.fn().mockRejectedValue({ code: 'STEP_UP_REQUIRED', status: 403 }),
          },
        },
      } as unknown as LudyClient;
      const stepUpOutcome = await loadHrPayrollVietQrList(
        { client: stepUpClient, isGateUnlocked: () => true, onKernelError },
        RUN_ID,
      );
      expect(stepUpOutcome).toMatchObject({ ok: false, reason: 'kernel-step-up' });
      expect(onKernelError).not.toHaveBeenCalled();

      const authClient = {
        hr: {
          payroll: {
            vietqrList: vi.fn().mockRejectedValue({ code: 'UNAUTHENTICATED', status: 401 }),
          },
        },
      } as unknown as LudyClient;
      const authOutcome = await loadHrPayrollVietQrList(
        { client: authClient, isGateUnlocked: () => true, onKernelError },
        RUN_ID,
      );
      expect(authOutcome).toMatchObject({ ok: false, reason: 'auth' });
      expect(onKernelError).toHaveBeenCalledTimes(1);

      expect(tVi(payrollCloseFailureMessageKey('vietqr-too-many-people'))).toContain('100');
      expect(tEn(payrollCloseFailureMessageKey('vietqr-too-many-people'))).toContain('bulk bank');
    });
  });

  describe('Ly audit deterministic fallback, decimal formatting, and VietQR helpers', () => {
    it('shows Ly summary with tainted:true when AI is used and falls back deterministically when AI is off/over_budget/error', () => {
      const base: HrPayrollCloseHubAuditResult = {
        ai: 'used',
        tainted: true,
        month: '2026-12',
        legalEntityId: LE_ID,
        overallStatus: 'attention',
        completedStagesCount: 4,
        readinessPct: 67,
        blockingCount: 0,
        warningCount: 2,
        summary: 'Ly AI audit summary for December close.',
        highlights: ['GL reconciled to 0 VND'],
        nextActions: ['Complete 2 missing bank accounts'],
        deterministicSummary: 'Deterministic close audit: 4/6 stages complete, 0 blocking, 2 warnings.',
      };

      const aiUsed = resolvePayrollCloseAuditDisplay(base);
      expect(aiUsed.isAi).toBe(true);
      expect(aiUsed.tainted).toBe(true);
      expect(aiUsed.text).toBe(base.summary);

      for (const mode of ['off', 'over_budget', 'error'] as const) {
        const fallback = resolvePayrollCloseAuditDisplay({ ...base, ai: mode, summary: '' });
        expect(fallback.isAi).toBe(false);
        expect(fallback.aiMode).toBe(mode);
        expect(fallback.tainted).toBe(true);
        expect(fallback.text).toBe(base.deterministicSummary);
        expect(fallback.highlights).toEqual(base.highlights);
        expect(fallback.nextActions).toEqual(base.nextActions);
      }
    });

    it('formats signed VND deltas via decimal strings without float drift', () => {
      expect(formatSignedVndDelta('0', 'vi')).toBe('0 ₫');
      expect(formatSignedVndDelta('0.00', 'en')).toBe('0 ₫');
      expect(formatSignedVndDelta('1500000', 'vi')).toBe('+1.500.000 ₫');
      expect(formatSignedVndDelta('-250000', 'en')).toBe('-250,000 ₫');
      expect(formatSignedVndDelta('900719925474099312', 'vi')).toBe('+900.719.925.474.099.312 ₫');
    });

    it('filters VietQR items, selects active run, and formats native share text', () => {
      const readyItem: HrPayrollVietQrItem = {
        employeeId: EMP_READY_ID,
        displayName: 'Nguyễn Văn An',
        bankCode: 'VCB',
        bankShortName: 'Vietcombank',
        napasBin: '970436',
        maskedAccount: '******4050',
        accountNumber: '1020304050',
        amount: '15000000',
        memo: 'LUONG122026',
        status: 'ready',
        qrPayload: SAMPLE_VIETQR_PAYLOAD,
      };
      const skippedItem: HrPayrollVietQrItem = {
        employeeId: EMP_SKIP_ID,
        displayName: 'Trần Thị Bình',
        bankCode: null,
        bankShortName: null,
        napasBin: null,
        maskedAccount: null,
        accountNumber: null,
        amount: '12000000',
        memo: 'LUONG122026',
        status: 'missing_bank',
        qrPayload: null,
      };

      expect(filterVietQrItems([readyItem, skippedItem], 'all')).toHaveLength(2);
      expect(filterVietQrItems([readyItem, skippedItem], 'ready').map((i) => i.employeeId)).toEqual([EMP_READY_ID]);
      expect(filterVietQrItems([readyItem, skippedItem], 'attention').map((i) => i.employeeId)).toEqual([EMP_SKIP_ID]);

      const runs: HrPayrollRunSummary[] = [
        {
          id: RUN_ID,
          legalEntityId: LE_ID,
          month: '2026-12',
          status: 'approved',
          workingDays: '26',
          lines: 12,
          refused: 0,
          totals: {
            gross: '180000000',
            employeeInsurance: '18900000',
            employerInsurance: '38700000',
            unionFee: '3600000',
            taxableIncome: '120000000',
            pit: '6500000',
            net: '154600000',
            employerCost: '222300000',
          },
          approvedAt: '2026-12-28T08:00:00.000Z',
        },
      ];
      expect(resolveSelectedPayrollRun(runs, null)?.id).toBe(RUN_ID);
      expect(resolveSelectedPayrollRun(runs, RUN_ID)?.id).toBe(RUN_ID);
      expect(resolveSelectedPayrollRun([], null)).toBeNull();

      const shared = buildVietQrShareText({
        item: readyItem,
        month: '2026-12',
        locale: 'vi',
        labels: {
          heading: 'Thông tin chuyển khoản lương',
          recipient: 'Người nhận',
          bank: 'Ngân hàng',
          account: 'Số tài khoản',
          amount: 'Số tiền',
          memo: 'Nội dung',
          disclaimer: 'Không lưu ký.',
        },
      });
      expect(shared).toContain('Nguyễn Văn An');
      expect(shared).toContain('Vietcombank (VCB)');
      expect(shared).toContain('1020304050');
      expect(shared).toContain('15.000.000 ₫');
      expect(shared).toContain('LUONG122026');
    });
  });

  describe('zero-dependency local VietQR QR matrix & BMP encoder (vietqr-matrix.ts)', () => {
    it('encodes standard EMVCo/NAPAS 247 VietQR payloads with valid finder, timing, and dark module', () => {
      const res = encodeVietQrMatrix(SAMPLE_VIETQR_PAYLOAD);
      expect(res.version).toBe(6); // 122 bytes -> Version 6 (capacity 134 bytes, 41x41)
      expect(res.size).toBe(41);
      expect(res.modules).toHaveLength(41);
      for (const row of res.modules) {
        expect(row).toHaveLength(41);
      }

      // 3 finder patterns
      assertFinderPattern(res.modules, 0, 0);
      assertFinderPattern(res.modules, 0, res.size - 7);
      assertFinderPattern(res.modules, res.size - 7, 0);

      // Timing patterns
      for (let i = 8; i < res.size - 8; i += 1) {
        expect(res.modules[6]?.[i]).toBe(i % 2 === 0);
        expect(res.modules[i]?.[6]).toBe(i % 2 === 0);
      }

      // Dark module at (4 * version + 9, 8)
      expect(res.modules[4 * res.version + 9]?.[8]).toBe(true);
    });

    it('selects versions accurately across capacities and guards against empty or >271-byte payloads', () => {
      expect(encodeVietQrMatrix('HELLO-VIETQR').version).toBe(1);
      expect(encodeVietQrMatrix('HELLO-VIETQR').size).toBe(21);

      const maxPayload = 'A'.repeat(QR_MAX_UTF8_BYTES);
      const v10 = encodeVietQrMatrix(maxPayload);
      expect(v10.version).toBe(10);
      expect(v10.size).toBe(57);

      expect(buildVietQrBmpDataUri('')).toEqual({
        ok: false,
        reason: 'empty',
        byteLength: 0,
        maxBytes: QR_MAX_UTF8_BYTES,
      });

      const tooLong = 'A'.repeat(QR_MAX_UTF8_BYTES + 1);
      expect(buildVietQrBmpDataUri(tooLong)).toEqual({
        ok: false,
        reason: 'too-long',
        byteLength: QR_MAX_UTF8_BYTES + 1,
        maxBytes: QR_MAX_UTF8_BYTES,
      });
    });

    it('builds valid uncompressed 24-bit BI_RGB BMP bytes with white quiet zone and dark finder origin', () => {
      const matrix = encodeVietQrMatrix(SAMPLE_VIETQR_PAYLOAD);
      const quietZone = 4;
      const scale = 3;
      const bmp = qrMatrixToBmpBytes(matrix.modules, { scale, quietZone });
      const expectedDim = (matrix.size + quietZone * 2) * scale;

      expect(bmp.width).toBe(expectedDim);
      expect(bmp.height).toBe(expectedDim);
      expect(bmp.bytes[0]).toBe(0x42); // 'B'
      expect(bmp.bytes[1]).toBe(0x4d); // 'M'
      expect(readUint32LE(bmp.bytes, 2)).toBe(bmp.bytes.byteLength);
      expect(readUint32LE(bmp.bytes, 10)).toBe(54);
      expect(readUint32LE(bmp.bytes, 14)).toBe(40);
      expect(readUint32LE(bmp.bytes, 18)).toBe(expectedDim);
      expect(readUint32LE(bmp.bytes, 22)).toBe(expectedDim);
      expect(readUint16LE(bmp.bytes, 26)).toBe(1);
      expect(readUint16LE(bmp.bytes, 28)).toBe(24);
      expect(readUint32LE(bmp.bytes, 30)).toBe(0);

      const rowStride = (expectedDim * 3 + 3) & ~3;
      const pixelAt = (x: number, y: number) => {
        const bmpRow = expectedDim - 1 - y;
        const offset = 54 + bmpRow * rowStride + x * 3;
        return [bmp.bytes[offset], bmp.bytes[offset + 1], bmp.bytes[offset + 2]];
      };

      // Top-left quiet zone corner (0, 0) must be white
      expect(pixelAt(0, 0)).toEqual([0xff, 0xff, 0xff]);
      // Bottom-right quiet zone corner must be white
      expect(pixelAt(expectedDim - 1, expectedDim - 1)).toEqual([0xff, 0xff, 0xff]);
      // Top-left module of finder pattern (quietZone * scale, quietZone * scale) must be black
      expect(pixelAt(quietZone * scale, quietZone * scale)).toEqual([0x00, 0x00, 0x00]);
      // White ring cell inside finder at (1, 1) must be white
      expect(pixelAt((quietZone + 1) * scale, (quietZone + 1) * scale)).toEqual([0xff, 0xff, 0xff]);

      const uriResult = buildVietQrBmpDataUri(SAMPLE_VIETQR_PAYLOAD, { scale, quietZone });
      expect(uriResult.ok).toBe(true);
      if (uriResult.ok) {
        expect(uriResult.uri.startsWith('data:image/bmp;base64,Qk')).toBe(true);
        expect(uriResult.width).toBe(expectedDim);
        expect(uriResult.height).toBe(expectedDim);
      }
    });

    it('encodes UTF-8 and pure-TS base64 without Node Buffer', () => {
      const utf8 = encodeUtf8Bytes('Lương 12/2026');
      expect(Array.from(utf8)).toEqual(Array.from(new TextEncoder().encode('Lương 12/2026')));
      expect(encodeBytesToBase64(encodeUtf8Bytes('VietQR'))).toBe('VmlldFFS');
    });
  });

  describe('@ludy/kernel-contract Zod sync', () => {
    it('validates all built RPC inputs directly against @ludy/kernel-contract Zod schemas', async () => {
      const contract = await loadContract();

      expect(
        contract.zHrRunList.safeParse(buildPayrollRunsListInput({ limit: 24, legalEntityId: LE_ID })).success,
      ).toBe(true);
      expect(contract.zHrRunList.safeParse(buildPayrollRunsListInput()).success).toBe(true);

      const hubRead = buildPayrollCloseHubReadInput({ month: '2026-12', legalEntityId: LE_ID });
      expect(hubRead.ok).toBe(true);
      if (hubRead.ok) {
        expect(contract.zHrPayrollCloseHubReadInput.safeParse(hubRead.payload).success).toBe(true);
      }
      expect(buildPayrollCloseHubReadInput({ month: '2026-13' })).toEqual({
        ok: false,
        reason: 'invalid-month',
      });

      expect(
        contract.zHrPayrollCloseHubAiStatusInput.safeParse(
          buildPayrollCloseHubAiStatusInput({ legalEntityId: LE_ID }),
        ).success,
      ).toBe(true);

      const hubAudit = buildPayrollCloseHubAuditInput({
        month: '2026-12',
        legalEntityId: LE_ID,
        lang: 'vi',
        withAi: true,
      });
      expect(hubAudit.ok).toBe(true);
      if (hubAudit.ok) {
        expect(contract.zHrPayrollCloseHubAuditInput.safeParse(hubAudit.payload).success).toBe(true);
      }

      const runRef = buildPayrollRunIdInput(RUN_ID);
      expect(runRef.ok).toBe(true);
      if (runRef.ok) {
        expect(contract.zHrBankFileSummaryQuery.safeParse(runRef.payload).success).toBe(true);
        expect(contract.zHrPayrollVietQrQuery.safeParse(runRef.payload).success).toBe(true);
      }
    });
  });

  describe('i18n parity, coworker framing, and mobile hygiene', () => {
    it('maintains exact vi/en key and placeholder parity with zero em/en dashes and operational Ly framing', () => {
      const viMap = HR_PAYROLL_CLOSE_MESSAGES.vi;
      const enMap = HR_PAYROLL_CLOSE_MESSAGES.en;
      expect(Object.keys(viMap).sort()).toEqual(Object.keys(enMap).sort());

      for (const [key, viVal] of Object.entries(viMap)) {
        const enVal = enMap[key as keyof typeof viMap];
        expect(viVal.trim(), `vi.${key}`).not.toBe('');
        expect(enVal.trim(), `en.${key}`).not.toBe('');
        expect(viVal, `vi.${key}`).not.toMatch(/[—–]/);
        expect(enVal, `en.${key}`).not.toMatch(/[—–]/);
        expect(viVal, `vi.${key}`).not.toMatch(/Hỏi Ly|trợ lý Ly|chatbot/i);
        expect(enVal, `en.${key}`).not.toMatch(/Ask Ly|Ly assistant|chatbot/i);
        expect(viVal.match(/\{\w+\}/g)?.sort() ?? [], `vi.${key}`).toEqual(
          enVal.match(/\{\w+\}/g)?.sort() ?? [],
        );
      }

      const tVi = createTranslator('vi');
      const tEn = createTranslator('en');
      expect(tVi('hr.payrollClose.ly.btn')).toBe('Ly kiểm tra trước chi lương');
      expect(tEn('hr.payrollClose.ly.btn')).toBe('Ly pre-disbursement check');
    });

    it('enforces mobile source hygiene, purge wiring, and zero external QR URLs', () => {
      const srcFiles = [
        'src/screens/hr/vietqr-matrix.ts',
        'src/screens/hr/payroll-close-model.ts',
        'src/screens/hr/payroll-close-actions.ts',
        'src/screens/hr/i18n-payroll-close.ts',
        'src/screens/hr/HrPayrollCloseSection.tsx',
        'src/screens/hr/HrOpsCommandView.tsx',
      ];

      for (const rel of srcFiles) {
        const text = readFileSync(join(MOBILE_ROOT, rel), 'utf8');
        expect(text.startsWith('// SPDX-License-Identifier: AGPL-3.0-only'), rel).toBe(true);
        expect(text, rel).not.toMatch(/@ludy\/kernel-contract|@ludy\/l10n-vn/);
        expect(text, rel).not.toMatch(/\bconsole\.(log|info|debug|warn|error|trace)\b/);
        expect(text, rel).not.toMatch(/\bBuffer\b/);
        expect(text, rel).not.toMatch(/AsyncStorage|localStorage|sessionStorage|expo-secure-store|expo-file-system|WebView|Linking\.openURL/);
        expect(text, rel).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
        expect(text, rel).not.toMatch(/img\.vietqr\.io|api\.qrserver\.com|chart\.googleapis\.com/i);
        expect(text, rel).not.toMatch(/[—–]/);
      }

      const workspaceSrc = readFileSync(
        join(MOBILE_ROOT, 'src/screens/hr/HrWorkspaceScreen.tsx'),
        'utf8',
      );
      expect(workspaceSrc).toContain('purgePayrollCloseQueries(qc)');

      const opsSrc = readFileSync(
        join(MOBILE_ROOT, 'src/screens/hr/HrOpsCommandView.tsx'),
        'utf8',
      );
      expect(opsSrc).toContain('HrPayrollCloseSection');
      expect(opsSrc).toContain('purgePayrollCloseQueries(qc)');
      expect(opsSrc).toContain("isActiveTab && activePill === 'payroll-close'");

      const sectionSrc = readFileSync(
        join(MOBILE_ROOT, 'src/screens/hr/HrPayrollCloseSection.tsx'),
        'utf8',
      );
      expect(sectionSrc).toContain('gcTime: 0');
      expect(sectionSrc).toContain('ListFooterComponent={undefined}');
      expect(sectionSrc).not.toMatch(/ListEmptyComponent=\{[^}]*:\s*null\b/);
      expect(sectionSrc).not.toMatch(/ListFooterComponent=\{null\}/);
    });
  });
});
