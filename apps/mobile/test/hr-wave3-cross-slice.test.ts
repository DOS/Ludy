// SPDX-License-Identifier: AGPL-3.0-only
// Stage 36 Wave 3 Cross-Slice Verification Suite (#9666):
// Verifies role gating matrix, biometric + cache-purge invariants, sealed-input memory wipe,
// query-prefix registration in HrWorkspaceScreen.clearChildHrQueries, AI-off deterministic fallbacks,
// Law 134/2025/QH15 recruiting invariants (when S36-1/2/3 files are present), and full hygiene/i18n parity.

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { createPayslipGate, purgePayslipQueries } from '../src/screens/hr/payslip-gate.ts';
import { canAccessHrSelfService } from '../src/screens/hr/model.ts';
import {
  canOpenSelfGrowthSubTab,
  HR_SELF_GROWTH_LINKED_QUERY_PREFIXES,
  HR_SELF_GROWTH_SHARED_QUERY_PREFIXES,
  resolveInitialSelfGrowthPill,
  resolveOkrDraftDisplay,
  wipeSealedBankDraft,
  wipeSealedDependentDraft,
} from '../src/screens/hr/self-growth-model.ts';

const MOBILE_ROOT = join(import.meta.dirname, '..');
const HR_DIR = join(MOBILE_ROOT, 'src', 'screens', 'hr');

function readHrFile(fileName: string): string {
  return readFileSync(join(HR_DIR, fileName), 'utf8');
}

function hrFileExists(fileName: string): boolean {
  return existsSync(join(HR_DIR, fileName));
}

function stripLineComments(src: string): string {
  return src
    .split('\n')
    .filter((line) => !line.trim().startsWith('//'))
    .join('\n');
}

describe('Wave 3 role gating matrix', () => {
  it('enforces STAFF_ROLES on self-growth and excludes viewer across all HR self-service', () => {
    const roles = ['owner', 'admin', 'member', 'viewer'] as const;
    for (const role of roles) {
      const expected = role !== 'viewer';
      expect(canAccessHrSelfService(role), role).toBe(expected);
      expect(canOpenSelfGrowthSubTab(role), role).toBe(expected);
    }
    expect(resolveInitialSelfGrowthPill(false)).toBe('growth');
    expect(resolveInitialSelfGrowthPill(true)).toBe('profile-tax');
  });

  it('verifies owner/admin-only hr-ops gating when S36-1 ops-pulse-model is present', async () => {
    if (!hrFileExists('ops-pulse-model.ts')) return;
    const mod = (await import(
      /* @vite-ignore */ pathToFileURL(join(HR_DIR, 'ops-pulse-model.ts')).href
    )) as Record<string, unknown>;
    const gateFn = (mod.canOpenHrOpsSubTab ?? mod.canAccessHrOps) as
      | ((role: 'owner' | 'admin' | 'member' | 'viewer') => boolean)
      | undefined;
    expect(typeof gateFn).toBe('function');
    if (typeof gateFn === 'function') {
      expect(gateFn('owner')).toBe(true);
      expect(gateFn('admin')).toBe(true);
      expect(gateFn('member')).toBe(false);
      expect(gateFn('viewer')).toBe(false);
    }
    const actionFeedScope = mod.hrOpsActionFeedScopeKey as
      | ((serverUrl: string, orgSlug: string) => readonly string[])
      | undefined;
    const executiveScope = mod.hrOpsExecutiveScopeKey as
      | ((serverUrl: string, orgSlug: string) => readonly string[])
      | undefined;
    if (typeof actionFeedScope === 'function') {
      expect(actionFeedScope('https://a.vn', 'org1')).toEqual([
        'hr',
        'ops-action-feed',
        'https://a.vn',
        'org1',
      ]);
    }
    if (typeof executiveScope === 'function') {
      expect(executiveScope('https://a.vn', 'org1')).toEqual([
        'hr',
        'ops-executive',
        'https://a.vn',
        'org1',
      ]);
    }
    if (hrFileExists('recruiting-model.ts')) {
      const recMod = (await import(
        /* @vite-ignore */ pathToFileURL(join(HR_DIR, 'recruiting-model.ts')).href
      )) as Record<string, unknown>;
      const recGate = recMod.canAccessHrRecruiting as
        | ((role: 'owner' | 'admin' | 'member' | 'viewer') => boolean)
        | undefined;
      expect(typeof recGate).toBe('function');
      if (typeof recGate === 'function') {
        expect(recGate('owner')).toBe(true);
        expect(recGate('admin')).toBe(true);
        expect(recGate('member')).toBe(false);
        expect(recGate('viewer')).toBe(false);
      }
      const recScope = recMod.hrRecruitingScopeKey as
        | ((serverUrl: string, orgSlug: string) => readonly string[])
        | undefined;
      if (typeof recScope === 'function') {
        expect(recScope('https://a.vn', 'org1')).toEqual([
          'hr',
          'recruiting',
          'https://a.vn',
          'org1',
        ]);
      }
    }
    const workspaceSrc = readHrFile('HrWorkspaceScreen.tsx');
    expect(workspaceSrc).toContain("'hr-ops'");
  });
});

describe('Wave 3 cache purge & clearChildHrQueries registration', () => {
  it('registers all 10 S36-4 query prefixes in HrWorkspaceScreen.clearChildHrQueries with linked-only keys cleared even when includeTeam is false', () => {
    const workspaceSrc = readHrFile('HrWorkspaceScreen.tsx');
    const clearFnStart = workspaceSrc.indexOf('function clearChildHrQueries');
    const clearFnEnd = workspaceSrc.indexOf('function handleChildScopeRevoked');
    expect(clearFnStart).toBeGreaterThan(-1);
    expect(clearFnEnd).toBeGreaterThan(clearFnStart);

    const clearBody = workspaceSrc.slice(clearFnStart, clearFnEnd);
    const includeTeamSplit = clearBody.indexOf('if (includeTeam)');
    expect(includeTeamSplit).toBeGreaterThan(-1);

    const alwaysClearedBlock = clearBody.slice(0, includeTeamSplit);
    const teamClearedBlock = clearBody.slice(includeTeamSplit);

    for (const linkedPrefix of HR_SELF_GROWTH_LINKED_QUERY_PREFIXES) {
      expect(alwaysClearedBlock, linkedPrefix).toContain(
        `['hr', '${linkedPrefix}', serverUrl, orgSlug]`,
      );
    }
    for (const sharedPrefix of HR_SELF_GROWTH_SHARED_QUERY_PREFIXES) {
      expect(teamClearedBlock, sharedPrefix).toContain(
        `['hr', '${sharedPrefix}', serverUrl, orgSlug]`,
      );
    }

    expect(workspaceSrc).toContain("id: 'self-growth'");
    expect(workspaceSrc).toContain('HrSelfGrowthView');
    expect(workspaceSrc).toContain('canOpenSelfGrowthSubTab');

    // Sibling S36-1/2/3 query registrations when present on dev
    if (hrFileExists('ops-pulse-model.ts')) {
      expect(clearBody).toMatch(/ops-action-feed|hrOpsActionFeedScopeKey/);
      expect(clearBody).toMatch(/ops-executive|hrOpsExecutiveScopeKey/);
    }
    if (hrFileExists('payroll-close-model.ts')) {
      expect(clearBody).toContain('purgePayrollCloseQueries');
    }
    if (hrFileExists('recruiting-model.ts')) {
      expect(clearBody).toMatch(/recruiting|hrRecruitingScopeKey/i);
    }
  });

  it('enforces biometric lock + memory-only query purge on payslip-gate and S36-2 payroll-close when present', async () => {
    const removed: unknown[] = [];
    const cancelled: unknown[] = [];
    const fakeQc = {
      cancelQueries: vi.fn(async (arg: unknown) => {
        cancelled.push(arg);
      }),
      removeQueries: vi.fn((arg: unknown) => {
        removed.push(arg);
      }),
    };

    const gate = createPayslipGate({
      authenticate: vi.fn().mockResolvedValue(true),
      level: vi.fn().mockResolvedValue('biometric'),
      purgeQueries: () => purgePayslipQueries(fakeQc),
    });

    const unlock = await gate.unlock('https://a.vn:org1:u1', 'Unlock');
    expect(unlock).toEqual({ ok: true });
    expect(gate.snapshot().status).toBe('unlocked');

    gate.syncContext({
      scopeKey: 'https://a.vn:org1:u1',
      isActiveTab: true,
      isAppActive: false,
      isBackgrounded: true,
      isSessionActive: true,
    });
    expect(gate.snapshot().status).toBe('locked');
    expect(removed.length).toBeGreaterThanOrEqual(2);
    expect(cancelled.length).toBeGreaterThanOrEqual(2);

    if (hrFileExists('payroll-close-model.ts')) {
      const mod = (await import(
        /* @vite-ignore */ pathToFileURL(join(HR_DIR, 'payroll-close-model.ts')).href
      )) as {
        purgePayrollCloseQueries?: (qc: typeof fakeQc) => void;
      };
      expect(typeof mod.purgePayrollCloseQueries).toBe('function');
      if (mod.purgePayrollCloseQueries) {
        const payrollRemoved: unknown[] = [];
        const payrollQc = {
          cancelQueries: vi.fn(async () => undefined),
          removeQueries: vi.fn((arg: unknown) => {
            payrollRemoved.push(arg);
          }),
        };
        mod.purgePayrollCloseQueries(payrollQc);
        expect(payrollRemoved.length).toBeGreaterThanOrEqual(2);
      }
    }
  });
});

describe('Wave 3 sealed-input memory wipe & AI-off invariants', () => {
  it('enforces sealed input wipe on submit, collapse, pill/tab leave, unmount, background, and org switch in HrSelfGrowthView', () => {
    const viewSrc = readHrFile('HrSelfGrowthView.tsx');
    expect(viewSrc).toContain('AppState.addEventListener');
    expect(viewSrc).toContain('wipeAllSealedInputs');
    expect(viewSrc).toContain('wipeSealedBankDraft');
    expect(viewSrc).toContain('wipeSealedDependentDraft');
    expect(viewSrc).toContain('proposedBankAccountMasked');
    expect(viewSrc).toContain('hasIdentityNumber');
    expect(viewSrc).toContain('hasTaxCode');
    expect(viewSrc).toContain('secureTextEntry');
    expect(viewSrc).toContain('accessibilityRole="tablist"');
    expect(viewSrc).toContain('accessibilityRole="tab"');
    expect(viewSrc).toContain('keyboardShouldPersistTaps="handled"');
    expect(viewSrc).not.toMatch(/ListEmptyComponent=\{null\}|ListFooterComponent=\{null\}/);

    expect(wipeSealedBankDraft()).toEqual({ bankAccountNumber: '' });
    expect(wipeSealedDependentDraft()).toEqual({ identityNumber: '', taxCode: '' });
  });

  it('enforces 100% AI-off deterministic fallback for OKR draft and Law 134 recruiting invariants when S36-3 is present', () => {
    const offRes = resolveOkrDraftDisplay({
      status: 'off',
      draftNote: null,
      deterministicSummary: 'Deterministic progress: 60%.',
      progressPct: '60',
      completedLinkedTasks: 3,
      totalLinkedTasks: 5,
    });
    expect(offRes.isAiDraft).toBe(false);
    expect(offRes.text).toBe('Deterministic progress: 60%.');

    if (hrFileExists('HrRecruitingSection.tsx') && hrFileExists('recruiting-model.ts')) {
      const recModelSrc = readHrFile('recruiting-model.ts');
      const recViewSrc = readHrFile('HrRecruitingSection.tsx');
      const combined = `${recModelSrc}\n${recViewSrc}`;
      expect(combined).toMatch(/autoRejected|humanDecisionRequired/);
      expect(combined).toMatch(/includeNotes/);
    }
  });
});

describe('Wave 3 cross-slice hygiene, SPDX, i18n wiring, and zero forbidden deps', () => {
  it('enforces mobile hygiene across every file in apps/mobile/src/screens/hr/', () => {
    const hrFiles = readdirSync(HR_DIR).filter((name) => name.endsWith('.ts') || name.endsWith('.tsx'));
    expect(hrFiles).toContain('HrSelfGrowthView.tsx');
    expect(hrFiles).toContain('self-growth-model.ts');
    expect(hrFiles).toContain('self-growth-actions.ts');
    expect(hrFiles).toContain('i18n-self-growth.ts');

    for (const fileName of hrFiles) {
      const rel = `src/screens/hr/${fileName}`;
      const content = readHrFile(fileName);
      const firstLine = content.split('\n', 1)[0] ?? '';
      const codeOnly = stripLineComments(content);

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
      if (fileName.endsWith('.tsx')) {
        expect(codeOnly, rel).not.toMatch(/ListEmptyComponent=\{null\}|ListFooterComponent=\{null\}/);
      }
    }

    const i18nSrc = readFileSync(join(MOBILE_ROOT, 'src', 'i18n.ts'), 'utf8');
    expect(i18nSrc).toContain('...HR_SELF_GROWTH_MESSAGES.vi');
    expect(i18nSrc).toContain('...HR_SELF_GROWTH_MESSAGES.en');

    const pkg = JSON.parse(readFileSync(join(MOBILE_ROOT, 'package.json'), 'utf8')) as {
      dependencies: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    for (const dep of Object.keys({ ...pkg.dependencies, ...pkg.devDependencies })) {
      expect(dep).not.toMatch(/qrcode|async-storage|mmkv|sqlite|webview/i);
    }
  });
});
