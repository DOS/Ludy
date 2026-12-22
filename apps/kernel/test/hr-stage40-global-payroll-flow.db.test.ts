// SPDX-License-Identifier: AGPL-3.0-only
// Stage 40 S40-2 PG17 DB integration tests (#11626, docs/plan/payroll.md section 42):
// 1. Multi-currency Global Mode payroll run execution (USD & JPY), active org/employee
//    `global_deduction_rule` application, ZERO VN BHXH/BHYT/BHTN/KPCD/PIT/rules_used,
//    approval without HR_RULES_COMMENTARY, DTO `currency` + `localizationPack`, and balanced
//    multi-currency GL posting under `us_gaap`, `uk_gaap`, and `ifrs_sme` (4-digit accounts
//    6200/2110/2220/2390) via human R3 Inbox approval (`kernel.proposal.request` ->
//    `finance.payroll_posting.record`), plus fail-closed currency mismatch refusal (422).
// 2. Global contractor payout execution (decimal currency amount, optional voluntary withholding,
//    skips VN 2,000,000 VND threshold & 08/CK-TNCN), international bank code support, and
//    multi-currency GL posting (`6200`/`2220`/`2390`) + currency mismatch refusal.
// 3. Payroll Budget Finance bridge unlock for Global orgs (`finance.overview` multi-currency read,
//    0% VN employer burden, 0 Tet cliff, `currency`/`localizationPack` DTOs, graceful `apps_off` fallback).
// 4. English payslip PDF (`hr.payroll.line.payslipPdf` & `hr.self.payslip.pdf` self-only isolation,
//    valid %PDF-1.7 output, zero VN statutory strings for Global).
// 5. Step-up-MFA generic CSV bank payout export (`hr.payroll.bank_file.exportCsv`, 403 without fresh MFA,
//    RFC 4180 CSV + formula-injection neutralization, audit-before-decrypt zero PII, 422 on VN run).
// 6. Ly 3 deterministic checks (`llmCost: 0`) + metered brief orchestrator (`generateHrGlobalPayrollBrief`)
//    with AI-off deterministic fallback and zero-PII audit, plus 422 on VN org.
// 7. Content-free VyTasksRail watches (`global-payroll-draft-open`, `global-payroll-missing-payout-details`)
//    emitted ONLY for Global org owners/admins (NEVER VN orgs or members).
// 8. Vietnam (`vn`, `VND`, `tt133`) regression parity.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type {
  HrActionFeedResult,
  HrBankFileCsvExportResult,
  HrBudgetForecastResult,
  HrBudgetPlanSeedBaselineResult,
  HrBudgetSimulateHireResult,
  HrContractorPayoutSummary,
  HrContractorPayoutWriteResult,
  HrContractorPostingResult,
  HrGlobalPayrollAiStatusResult,
  HrPayslipPdfResult,
  HrRunSheet,
  HrRunSummary,
  HrRunWritten,
  HrSelfPayslipSummary,
  HrWritten,
} from '@ludy/kernel-contract';
import {
  CredentialVault,
  Runtime,
  SUBJECT_WRAP_INFO,
  SubjectVault,
  parseVaultKey,
} from '@ludy/kernel-runtime';
import {
  calculatePerWorkedDayAllowance,
  calculateThirteenthMonthSalary,
  evaluateAttendanceBonusPolicy,
  money,
} from '@ludy/l10n-vn';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import {
  buildVietnamPayslipRows,
  computeBranchAllocationPure,
  computeOffboardingSettlementFromData,
  hrCommands,
  hrQueries,
  type HrGlobalPayrollBriefSourceData,
} from '@ludy/mod-hr';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import { generateHrGlobalPayrollBrief, hrGlobalPayrollAi } from '../src/hr-global-payroll-ai.ts';
import { createSessionStatusSource } from '../src/sessions.ts';
import { TEST_MANIFESTS } from './manifests.ts';

// Keep VN rules/maps confirmed ONLY for the explicit VN parity regression test;
// Global Mode tests work even without VN commentary confirmation (tested with real behavior).
vi.mock('@ludy/l10n-vn', async (importOriginal) => {
  const real = await importOriginal<typeof import('@ludy/l10n-vn')>();
  return {
    ...real,
    PAYROLL_RULES: Object.freeze(
      real.PAYROLL_RULES.map((row) => Object.freeze({ ...row, status: 'confirmed' as const })),
    ),
    PAYROLL_POSTING_MAPS: Object.freeze(
      Object.fromEntries(
        Object.entries(real.PAYROLL_POSTING_MAPS).map(([regime, map]) => [
          regime,
          Object.freeze({
            ...map,
            status: 'confirmed' as const,
            adjustments: Object.freeze({ ...map.adjustments, status: 'confirmed' as const }),
          }),
        ]),
      ),
    ) as typeof real.PAYROLL_POSTING_MAPS,
  };
});

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('HR Stage 40 S40-2 Global payroll engines, multi-currency GL, PDF, CSV, Ly & Vy (#11626)', () => {
  const dbName = `ludy_test_hr40s2_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let adminPool: pg.Pool;
  let appPool: pg.Pool;
  let rt: Runtime;
  const root = parseVaultKey(randomBytes(32).toString('base64'));
  const subjectVault = new SubjectVault(new CredentialVault([root]).deriveKeys(SUBJECT_WRAP_INFO));

  const asUser = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal1' as const,
    sessionId: randomUUID(),
  });
  const asMfa = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal2' as const,
    mfaAt: Math.floor(Date.now() / 1000),
    sessionId: randomUUID(),
  });

  async function setupOrg(
    prefix: string,
    locale?: { countryCode: string; localizationPack: 'vn' | 'global'; baseCurrency: string },
    booksRegime?: 'us_gaap' | 'uk_gaap' | 'ifrs_sme',
  ) {
    const tag = `${prefix}-${randomUUID().slice(0, 8)}`;
    const db = createDb(appPool);
    const person = (role: string, name: string) =>
      upsertIdentity(db, {
        issuer: 'hr40s2',
        subject: `${role}-${tag}`,
        email: `${role}-${tag}@hr40s2.test`,
        name,
      });

    const owner = await person('owner', 'Org Owner S402');
    const admin = await person('admin', 'Org Admin S402');
    const member = await person('member', 'Org Member S402');
    const member2 = await person('member2', 'Org Member2 S402');

    const { orgId } = await createOrg(rt, asMfa(owner), `Org S402 ${tag}`, undefined, undefined, locale);
    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'member')`,
      [orgId, admin, member, member2],
    );

    const exec = <O>(
      userId: string,
      name: string,
      input: unknown = {},
      actor: ReturnType<typeof asUser> | ReturnType<typeof asMfa> = asMfa(userId),
    ) => rt.execute<O>(name, input, { actor, orgId, idempotencyKey: randomUUID() });
    const query = <O>(
      userId: string,
      name: string,
      input: unknown = {},
      actor: ReturnType<typeof asUser> | ReturnType<typeof asMfa> = asMfa(userId),
    ) => rt.query<O>(name, input, { actor, orgId });

    const legalEntityId = (
      await adminPool.query<{ id: string }>(
        `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 ORDER BY is_default DESC, id ASC LIMIT 1`,
        [orgId],
      )
    ).rows[0]!.id;

    if (booksRegime) {
      await exec(owner, 'finance.books.configure_global', {
        legalEntityId,
        regime: booksRegime,
        fiscalYearEndMonth: 12,
      });
    }

    return {
      orgId,
      legalEntityId,
      owner,
      admin,
      member,
      member2,
      exec,
      query,
    };
  }

  beforeAll(async () => {
    const rootClient = new pg.Client({ connectionString: ADMIN as string });
    await rootClient.connect();
    await rootClient.query(`CREATE DATABASE ${dbName}`);
    await rootClient.end();

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();

    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });

    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'test-app-pw';

    adminPool = createPool({ connectionString: adminUrl, max: 2, resetOnRelease: false });
    appPool = createPool({ connectionString: appUrl.toString(), max: 4 });

    rt = new Runtime(createDb(appPool), {
      manifests: TEST_MANIFESTS,
      sessions: createSessionStatusSource('off'),
      subjectVault,
      readAuditKey: randomBytes(32),
      stepUp: 'required' as const,
    }).register({
      commands: [...kernelCommands, ...hrCommands, ...financeCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...hrQueries, ...financeQueries],
    });
  }, 420_000);

  afterAll(async () => {
    await Promise.allSettled([adminPool?.end(), appPool?.end()]);
    if (ADMIN) {
      const rootClient = new pg.Client({ connectionString: ADMIN });
      await rootClient.connect();
      await rootClient.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
      await rootClient.end();
    }
  });

  it('runs Global USD payroll with voluntary deduction rules, posts balanced US GAAP GL via Inbox R3, generates English PDF, exports MFA CSV with formula guard, runs Ly brief & Vy watches', async () => {
    const o = await setupOrg(
      'us-full',
      { countryCode: 'US', localizationPack: 'global', baseCurrency: 'USD' },
      'us_gaap',
    );

    // Add two employees: E1 with international SWIFT code + sealed payout reference + formula-injection display name;
    // E2 without bank details (to trigger Ly missing-payout check and Vy watch).
    const emp1 = await o.exec<HrWritten>(o.owner, 'hr.payroll.employee.add', {
      legalEntityId: o.legalEntityId,
      displayName: '=CMD|Alice Global',
      accountNumber: 'US89370400440532013000',
      bankCode: 'CHASUS33',
      employment: {
        effectiveFrom: '2026-01-01',
        contractType: 'indefinite',
        baseWage: '5000.00',
        region: 'I',
      },
    });
    const emp2 = await o.exec<HrWritten>(o.owner, 'hr.payroll.employee.add', {
      legalEntityId: o.legalEntityId,
      displayName: 'Bob Missing Bank',
      employment: {
        effectiveFrom: '2026-01-01',
        contractType: 'indefinite',
        baseWage: '4000.00',
        region: 'I',
      },
    });
    await adminPool.query(
      `UPDATE ludy_hr.payroll_employee SET user_id = $3 WHERE org_id = $1 AND id = $2`,
      [o.orgId, emp1.employeeId, o.member],
    );
    await adminPool.query(
      `UPDATE ludy_hr.payroll_employee SET user_id = $3 WHERE org_id = $1 AND id = $2`,
      [o.orgId, emp2.employeeId, o.member2],
    );

    // Configure active org-wide 10% withholding tax + employee-specific $150.50 health plan deduction.
    await o.exec(o.owner, 'hr.globalDeduction.rule.upsert', {
      legalEntityId: o.legalEntityId,
      code: 'FED_WHT',
      label: 'Federal Withholding',
      kind: 'withholding_tax',
      calcMode: 'pct_of_gross',
      ratePct: '10',
      appliesToAll: true,
    });
    await o.exec(o.owner, 'hr.globalDeduction.rule.upsert', {
      legalEntityId: o.legalEntityId,
      code: 'HEALTH_E1',
      label: 'Health Insurance Plan',
      kind: 'benefit_deduction',
      calcMode: 'flat',
      flatAmount: '150.50',
      appliesToAll: false,
      employeeId: emp1.employeeId,
    });

    // Open Sept 2026 run (prior baseline) and approve so Oct 2026 can test +/-25% net variance check.
    const sepRun = await o.exec<HrRunWritten>(o.owner, 'hr.payroll.run.open', { month: '2026-09' });
    const sepSheet = await o.query<HrRunSheet>(o.owner, 'hr.payroll.run.sheet', { runId: sepRun.runId });
    expect(sepSheet.run.currency).toBe('USD');
    expect(sepSheet.run.localizationPack).toBe('global');

    // Verify zero VN statutory amounts or VN rules_used.
    const emp1SepLine = sepSheet.lines.find((l) => l.employeeId === emp1.employeeId)!;
    expect(emp1SepLine.status).toBe('calculated');
    expect(Number(emp1SepLine.figures?.gross)).toBe(5000);
    expect(Number(emp1SepLine.figures?.employeeInsurance)).toBe(0);
    expect(Number(emp1SepLine.figures?.employerInsurance)).toBe(0);
    expect(Number(emp1SepLine.figures?.unionFee)).toBe(0);
    expect(Number(emp1SepLine.figures?.pit)).toBe(500); // 10% withholding_tax
    expect(Number(emp1SepLine.figures?.net)).toBe(4349.5); // 5000 - 500 - 150.50
    expect(Number(emp1SepLine.figures?.employerCost)).toBe(5000);
    expect(sepSheet.rules).toEqual([]);

    await o.exec<HrRunWritten>(o.owner, 'hr.payroll.run.approve', {
      runId: sepRun.runId,
      fingerprint: sepSheet.fingerprint,
      acceptFlags: true,
    });

    // Give emp1 a +40% raise effective 2026-10-01 to trigger global_net_variance_outlier (>25%).
    await o.exec(o.owner, 'hr.payroll.employment.add', {
      employeeId: emp1.employeeId,
      effectiveFrom: '2026-10-01',
      contractType: 'indefinite',
      baseWage: '7000.00',
      region: 'I',
    });

    const octRun = await o.exec<HrRunWritten>(o.owner, 'hr.payroll.run.open', { month: '2026-10' });
    const runs = await o.query<HrRunSummary[]>(o.owner, 'hr.payroll.run.list', {});
    expect(runs.find((r) => r.id === octRun.runId)).toMatchObject({
      currency: 'USD',
      localizationPack: 'global',
    });

    // VyTasksRail watches: Global org owner sees global-payroll-draft-open + global-payroll-missing-payout-details
    // with llmCost: 0 and zero raw amounts/PII; member sees neither.
    const feedOwner = await o.query<HrActionFeedResult>(o.owner, 'hr.action_feed', {});
    expect(feedOwner.llmCost).toBe(0);
    const globalDraftWatch = feedOwner.items.find((i) => i.id === 'global-payroll-draft-open');
    const globalBankWatch = feedOwner.items.find((i) => i.id === 'global-payroll-missing-payout-details');
    expect(globalDraftWatch).toMatchObject({
      category: 'global_payroll_draft_open',
      count: 1,
      href: '/hr/payroll',
      tabHint: 'global_close',
    });
    expect(globalBankWatch).toMatchObject({
      category: 'global_payroll_missing_payout_details',
      count: 1,
      href: '/hr/employees',
    });
    expect(feedOwner.items.some((i) => i.id === 'draft-payroll-runs')).toBe(false);
    expect(JSON.stringify(feedOwner)).not.toContain('Alice Global');
    expect(JSON.stringify(feedOwner)).not.toContain('7000');

    const feedMember = await o.query<HrActionFeedResult>(o.member, 'hr.action_feed', {});
    expect(feedMember.items.some((i) => i.id === 'global-payroll-draft-open')).toBe(false);
    expect(feedMember.items.some((i) => i.id === 'global-payroll-missing-payout-details')).toBe(false);

    // Ly 3 deterministic checks + AI-off orchestrator brief on Oct draft run.
    const aiStatus = await o.query<HrGlobalPayrollAiStatusResult>(o.owner, 'hr.globalPayroll.ai_status', {});
    expect(typeof aiStatus.aiStopped).toBe('boolean');

    const briefPorts = {
      read: (input: { runId: string; lang?: 'vi' | 'en' | undefined }) =>
        o.query<HrGlobalPayrollBriefSourceData>(o.owner, 'hr.globalPayroll.brief.read', input),
      isAiStopped: async () => true,
      record: (auditInput: {
        runId: string;
        month: string;
        currency: string;
        lang: 'vi' | 'en';
        aiOk: boolean;
        aiOutcome: 'ok' | 'off' | 'budget' | 'rate_limited' | 'refused' | 'unavailable';
        checkCount: number;
        flaggedCheckCount: number;
      }) => o.exec(o.owner, 'hr.globalPayroll.brief.audit', auditInput),
    };
    const brief = await generateHrGlobalPayrollBrief(
      hrGlobalPayrollAi(null, new DraftBudget()),
      briefPorts,
      rt,
      o.orgId,
      asMfa(o.owner),
      { runId: octRun.runId!, lang: 'en' },
    );
    expect(brief.currency).toBe('USD');
    expect(brief.localizationPack).toBe('global');
    expect(brief.tainted).toBe(true);
    expect(brief.humanApprovalRequired).toBe(true);
    expect(brief.ai).toEqual({ ok: false, reason: 'off' });
    expect(brief.checks).toHaveLength(3);
    expect(brief.checks.every((c) => c.llmCost === 0)).toBe(true);
    expect(brief.checks.find((c) => c.code === 'global_missing_payout_details')).toMatchObject({
      severity: 'warn',
      count: 1,
    });
    expect(brief.checks.find((c) => c.code === 'global_net_variance_outlier')).toMatchObject({
      severity: 'warn',
      count: 1,
    });
    expect(brief.checks.find((c) => c.code === 'global_vn_statutory_leak_guard')).toMatchObject({
      severity: 'info',
      count: 0,
    });
    // Zero employee name or money in brief audit_event.
    const briefAudits = await adminPool.query<{ detail: unknown }>(
      `SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'hr.globalPayroll.brief.audit'`,
      [o.orgId],
    );
    expect(briefAudits.rows.length).toBeGreaterThanOrEqual(1);
    expect(JSON.stringify(briefAudits.rows)).not.toContain('Alice');
    expect(JSON.stringify(briefAudits.rows)).not.toContain('7000');

    // Global adjustment guard: rejects non-zero VN insurance/union fee on a Global run.
    await expect(
      o.exec(o.owner, 'hr.payroll.line.adjust', {
        runId: octRun.runId,
        adjustsRunId: sepRun.runId,
        employeeId: emp1.employeeId,
        gross: '100.00',
        employeeInsurance: '10.00',
        employerInsurance: '0',
        unionFee: '0',
        taxableIncome: '90.00',
        pit: '0',
        funds: [{ fund: 'retirement_death', employee: '10.00', employer: '0' }],
        note: 'Invalid VN insurance adjustment on global run',
      }),
    ).rejects.toMatchObject({ code: 'HR_ADJUST_FUNDS', status: 422 });

    // Add bank details for emp2 so CSV export succeeds after approval.
    await o.exec(o.owner, 'hr.payroll.employee.edit', {
      employeeId: emp2.employeeId,
      accountNumber: 'GB29NWBK60161331926819',
      bankCode: 'NWBKGB2L',
    });

    const octSheet = await o.query<HrRunSheet>(o.owner, 'hr.payroll.run.sheet', { runId: octRun.runId });
    await o.exec<HrRunWritten>(o.owner, 'hr.payroll.run.approve', {
      runId: octRun.runId,
      fingerprint: octSheet.fingerprint,
      acceptFlags: true,
    });

    // Multi-currency US GAAP GL posting via human Inbox R3 approval (admin requests, owner approves).
    const req = await o.exec<{ proposalId: string }>(
      o.admin,
      'kernel.proposal.request',
      { command: 'finance.payroll_posting.record', input: { runId: octRun.runId } },
      asUser(o.admin),
    );
    const inboxItem = await o.query<{ revision: number }>(o.owner, 'kernel.inbox.get', { id: req.proposalId });
    const posted = await o.exec<{ voucherId: string; journalEntryId: string; code: string }>(
      o.owner,
      'kernel.proposal.approve',
      { id: req.proposalId, revision: inboxItem.revision },
    );

    const glLines = (
      await adminPool.query<{ account_code: string; debit: string; credit: string }>(
        `SELECT account_code, debit::text, credit::text
         FROM ludy_finance.journal_line
         WHERE org_id = $1 AND entry_id = $2
         ORDER BY account_code ASC`,
        [o.orgId, posted.journalEntryId],
      )
    ).rows;
    // Gross = 7000 + 4000 = 11000.00 -> Dr 6200 (Admin payroll expense)
    // Withholding tax (10%) = 1100.00 -> Cr 2220 (Taxes payable)
    // Voluntary deduction (150.50) -> Cr 2390 (Other payables)
    // Net = 11000 - 1100 - 150.50 = 9749.50 -> Cr 2110 (Payroll payable)
    expect(glLines).toEqual([
      { account_code: '2110', debit: '0.0000', credit: '9749.5000' },
      { account_code: '2220', debit: '0.0000', credit: '1100.0000' },
      { account_code: '2390', debit: '0.0000', credit: '150.5000' },
      { account_code: '6200', debit: '11000.0000', credit: '0.0000' },
    ]);

    // Currency mismatch fail-closed guard on payroll posting (422 HR_POSTING_CURRENCY_MISMATCH).
    await adminPool.query(
      `UPDATE ludy_kernel.tenant SET base_currency = 'EUR' WHERE org_id = $1`,
      [o.orgId],
    );
    await expect(
      o.exec(o.admin, 'kernel.proposal.request', {
        command: 'finance.payroll_posting.record',
        input: { runId: sepRun.runId },
      }),
    ).rejects.toMatchObject({ code: 'HR_POSTING_CURRENCY_MISMATCH', status: 422 });
    await adminPool.query(
      `UPDATE ludy_kernel.tenant SET base_currency = 'USD' WHERE org_id = $1`,
      [o.orgId],
    );

    // English payslip PDF (owner/admin & self member) + cross-employee isolation.
    const emp1OctLine = octSheet.lines.find((l) => l.employeeId === emp1.employeeId)!;
    const emp2OctLine = octSheet.lines.find((l) => l.employeeId === emp2.employeeId)!;

    const adminPdf = await o.query<HrPayslipPdfResult>(o.owner, 'hr.payroll.line.payslipPdf', {
      lineId: emp1OctLine.id,
    });
    expect(adminPdf.currency).toBe('USD');
    expect(adminPdf.localizationPack).toBe('global');
    expect(adminPdf.filename).toMatch(/^payslip-2026-10-.*\.pdf$/);
    const pdfBuf = Buffer.from(adminPdf.pdfBase64, 'base64');
    expect(pdfBuf.subarray(0, 8).toString('ascii')).toBe('%PDF-1.7');
    const pdfAscii = pdfBuf.toString('latin1');
    expect(pdfAscii).not.toContain('BHXH');
    expect(pdfAscii).not.toContain('BHYT');
    expect(pdfAscii).not.toContain('BHTN');
    expect(pdfAscii).not.toContain('KPCD');

    const selfList = await o.query<HrSelfPayslipSummary[]>(o.member, 'hr.self.payslips.list', {});
    expect(selfList.find((p) => p.lineId === emp1OctLine.id)).toMatchObject({
      currency: 'USD',
      localizationPack: 'global',
    });

    const selfPdf = await o.query<HrPayslipPdfResult>(o.member, 'hr.self.payslip.pdf', {
      lineId: emp1OctLine.id,
    });
    expect(Buffer.from(selfPdf.pdfBase64, 'base64').subarray(0, 8).toString('ascii')).toBe('%PDF-1.7');

    // Cross-employee member access denied 404.
    await expect(
      o.query(o.member, 'hr.self.payslip.pdf', { lineId: emp2OctLine.id }),
    ).rejects.toMatchObject({ status: 404 });

    // bankFileSummary recognizes international SWIFT bank codes cleanly on Global runs.
    const bankSummary = await o.query<{
      totalPayablePeople: number;
      missingAccountCount: number;
      missingBankCount: number;
      byBank: Array<{ bankCode: string; count: number }>;
    }>(o.owner, 'hr.payroll.bank_file.summary', { runId: octRun.runId });
    expect(bankSummary.totalPayablePeople).toBe(2);
    expect(bankSummary.missingAccountCount).toBe(0);
    expect(bankSummary.missingBankCount).toBe(0);
    expect(bankSummary.byBank.map((b) => b.bankCode).sort()).toEqual(['CHASUS33', 'NWBKGB2L']);

    // Generic CSV bank payout export: requires fresh MFA (403 without), neutralizes formula injection, audits before decrypt with zero PII.
    await expect(
      o.query(o.owner, 'hr.payroll.bank_file.exportCsv', { runId: octRun.runId }, asUser(o.owner)),
    ).rejects.toMatchObject({ code: 'STEP_UP_REQUIRED', status: 403 });

    // VN-only VietQR and VN bank file templates refuse Global runs cleanly (422) before opening bank accounts.
    await expect(
      o.query(o.owner, 'hr.payroll.vietqr.list', { runId: octRun.runId }, asMfa(o.owner)),
    ).rejects.toMatchObject({ code: 'HR_VIETQR_VN_ONLY', status: 422 });
    await expect(
      o.query(o.owner, 'hr.payroll.bank_file.get', { runId: octRun.runId, bankName: 'VCB' }, asMfa(o.owner)),
    ).rejects.toMatchObject({ code: 'HR_BANK_FILE_VN_ONLY', status: 422 });

    const csvRes = await o.query<HrBankFileCsvExportResult>(
      o.owner,
      'hr.payroll.bank_file.exportCsv',
      { runId: octRun.runId, paymentNote: '=HYPERLINK("http://evil")' },
      asMfa(o.owner),
    );
    expect(csvRes.currency).toBe('USD');
    expect(csvRes.rowCount).toBe(2);
    expect(csvRes.totalAmount).toBe('9749.50');
    expect(csvRes.filename).toBe('payroll-payout-2026-10-usd.csv');
    expect(csvRes.csv).toContain('seq,employee_name,payout_reference,bank_identifier,currency,amount,payment_note\r\n');
    expect(csvRes.csv).toContain("'=CMD|Alice Global");
    expect(csvRes.csv).toContain("'=HYPERLINK(");
    expect(csvRes.csv).toContain('CHASUS33');
    expect(csvRes.csv).toContain('NWBKGB2L');

    const csvAudits = await adminPool.query<{ detail: unknown }>(
      `SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'hr.payroll.bank_file.exportCsv'`,
      [o.orgId],
    );
    expect(csvAudits.rows.length).toBeGreaterThanOrEqual(1);
    const auditJson = JSON.stringify(csvAudits.rows);
    expect(auditJson).not.toContain('US89370400440532013000');
    expect(auditJson).not.toContain('Alice Global');
    expect(auditJson).not.toContain('9749.50');
  });

  it('supports Global JPY zero-decimal payroll, UK GAAP & IFRS SME GL posting, and Global contractor payouts + GL posting', async () => {
    const ukOrg = await setupOrg(
      'uk-contractor',
      { countryCode: 'GB', localizationPack: 'global', baseCurrency: 'GBP' },
      'uk_gaap',
    );
    const contractor = await ukOrg.exec<{ contractorId: string }>(ukOrg.owner, 'hr.contractor.create', {
      legalEntityId: ukOrg.legalEntityId,
      displayName: 'London Freelance Dev',
      residencyStatus: 'resident',
      bankCode: 'BARCGB22',
      bankAccount: 'GB82WEST12345698765432',
    });

    // Global contractor payout with voluntary 20% withholding (skips VN 2,000,000 VND threshold & 08/CK-TNCN).
    const payout = await ukOrg.exec<HrContractorPayoutWriteResult>(
      ukOrg.owner,
      'hr.contractor.payout.create',
      {
        contractorId: contractor.contractorId,
        payoutDate: '2026-10-15',
        description: 'October advisory sprint',
        costFunction: 'admin',
        grossAmount: '2500.50',
        withholdingMode: 'pct_of_gross',
        withholdingRatePct: '20',
        paymentMethod: 'bank',
      },
    );
    expect(payout.currency).toBe('GBP');
    expect(payout.localizationPack).toBe('global');
    expect(payout.pitAmount).toBe('500.10');
    expect(payout.netAmount).toBe('2000.40');

    await ukOrg.exec(ukOrg.owner, 'hr.contractor.payout.approve', { payoutId: payout.payoutId });
    await expect(
      ukOrg.query(ukOrg.owner, 'hr.contractor.vietqr.get', { payoutId: payout.payoutId }, asMfa(ukOrg.owner)),
    ).rejects.toMatchObject({ code: 'HR_VIETQR_VN_ONLY', status: 422 });
    const listRes = await ukOrg.query<HrContractorPayoutSummary[]>(
      ukOrg.owner,
      'hr.contractor.payout.list',
      { payoutMonth: '2026-10' },
    );
    expect(listRes[0]).toMatchObject({ currency: 'GBP', localizationPack: 'global' });

    // Submit multi-currency UK GAAP contractor GL posting proposal & approve.
    const postSubmit = await ukOrg.exec<HrContractorPostingResult>(
      ukOrg.admin,
      'hr.contractor.posting.submit',
      { payoutMonth: '2026-10', payoutIds: [payout.payoutId] },
      asUser(ukOrg.admin),
    );
    expect(postSubmit.regime).toBe('uk_gaap');
    expect(postSubmit.currency).toBe('GBP');
    expect(postSubmit.localizationPack).toBe('global');
    expect(postSubmit.payableAccount).toBe('2390');

    const cInbox = await ukOrg.query<{ revision: number }>(ukOrg.owner, 'kernel.inbox.get', {
      id: postSubmit.proposalId,
    });
    const cApproved = await ukOrg.exec<{ journalEntryId: string }>(
      ukOrg.owner,
      'kernel.proposal.approve',
      { id: postSubmit.proposalId, revision: cInbox.revision },
    );
    const cLines = (
      await adminPool.query<{ account_code: string; debit: string; credit: string }>(
        `SELECT account_code, debit::text, credit::text
         FROM ludy_finance.journal_line
         WHERE org_id = $1 AND entry_id = $2
         ORDER BY account_code ASC`,
        [ukOrg.orgId, cApproved.journalEntryId],
      )
    ).rows;
    expect(cLines).toEqual([
      { account_code: '2220', debit: '0.0000', credit: '500.1000' },
      { account_code: '2390', debit: '0.0000', credit: '2000.4000' },
      { account_code: '6200', debit: '2500.5000', credit: '0.0000' },
    ]);

    // Global JPY (0 minor units) + IFRS SME payroll run & GL posting.
    const jpOrg = await setupOrg(
      'jp-ifrs',
      { countryCode: 'JP', localizationPack: 'global', baseCurrency: 'JPY' },
      'ifrs_sme',
    );
    await jpOrg.exec<HrWritten>(jpOrg.owner, 'hr.payroll.employee.add', {
      legalEntityId: jpOrg.legalEntityId,
      displayName: 'Tokyo Engineer',
      employment: {
        effectiveFrom: '2026-01-01',
        contractType: 'indefinite',
        baseWage: '550000',
        region: 'I',
      },
    });
    const jpRun = await jpOrg.exec<HrRunWritten>(jpOrg.owner, 'hr.payroll.run.open', { month: '2026-10' });
    const jpSheet = await jpOrg.query<HrRunSheet>(jpOrg.owner, 'hr.payroll.run.sheet', { runId: jpRun.runId });
    expect(jpSheet.run.currency).toBe('JPY');
    expect(Number(jpSheet.lines[0]?.figures?.net)).toBe(550000);
    await jpOrg.exec(jpOrg.owner, 'hr.payroll.run.approve', {
      runId: jpRun.runId,
      fingerprint: jpSheet.fingerprint,
      acceptFlags: true,
    });

    const jpReq = await jpOrg.exec<{ proposalId: string }>(
      jpOrg.admin,
      'kernel.proposal.request',
      { command: 'finance.payroll_posting.record', input: { runId: jpRun.runId } },
      asUser(jpOrg.admin),
    );
    const jpInbox = await jpOrg.query<{ revision: number }>(jpOrg.owner, 'kernel.inbox.get', {
      id: jpReq.proposalId,
    });
    const jpPosted = await jpOrg.exec<{ journalEntryId: string }>(
      jpOrg.owner,
      'kernel.proposal.approve',
      { id: jpReq.proposalId, revision: jpInbox.revision },
    );
    const jpLines = (
      await adminPool.query<{ account_code: string; debit: string; credit: string }>(
        `SELECT account_code, debit::text, credit::text
         FROM ludy_finance.journal_line
         WHERE org_id = $1 AND entry_id = $2
         ORDER BY account_code ASC`,
        [jpOrg.orgId, jpPosted.journalEntryId],
      )
    ).rows;
    expect(jpLines).toEqual([
      { account_code: '2110', debit: '0.0000', credit: '550000.0000' },
      { account_code: '6200', debit: '550000.0000', credit: '0.0000' },
    ]);
  });

  it('unlocks Payroll Budget Finance bridge for Global USD orgs with 0% VN burden, 0 Tet cliff, and graceful apps_off fallback', async () => {
    const o = await setupOrg(
      'us-budget',
      { countryCode: 'US', localizationPack: 'global', baseCurrency: 'USD' },
      'us_gaap',
    );
    await o.exec<HrWritten>(o.owner, 'hr.payroll.employee.add', {
      legalEntityId: o.legalEntityId,
      displayName: 'Budget Staff US',
      employment: {
        effectiveFrom: '2026-01-01',
        contractType: 'indefinite',
        baseWage: '6000.00',
        region: 'I',
      },
    });
    // Seed USD cash on US GAAP opening balance (1010 Bank / 3000 Equity).
    await o.exec(o.owner, 'finance.opening_balance.post', {
      asOf: '2026-01-01',
      rows: [
        { rowNo: 1, accountCode: '1010', accountName: '', debit: '120000.00', credit: '' },
        { rowNo: 2, accountCode: '3000', accountName: '', debit: '', credit: '120000.00' },
      ],
    });

    const seeded = await o.exec<HrBudgetPlanSeedBaselineResult>(
      o.owner,
      'hr.budget.plan.seed_baseline',
      {
        legalEntityId: o.legalEntityId,
        fiscalYear: 2026,
        mode: 'annual_org',
        targetRevenueVnd: '40000.00',
        targetPayrollPctOfRevenue: '30',
        fallbackMonthlyCapVnd: '10000.00',
      },
    );
    expect(seeded.currency).toBe('USD');
    expect(seeded.localizationPack).toBe('global');

    const forecast = await o.query<HrBudgetForecastResult>(o.owner, 'hr.budget.forecast.get', {
      legalEntityId: o.legalEntityId,
      startMonth: '2026-10',
      horizonMonths: 6,
      includeTetAccrual: true,
      includeUnionFee: true,
    });
    expect(forecast.currency).toBe('USD');
    expect(forecast.localizationPack).toBe('global');
    expect(forecast.revenueBridge.financeAppEnabled).toBe(true);
    expect(forecast.revenueBridge.cashBalanceVnd).toBe('120000.00');
    expect(forecast.totals.totalEmployerBurdenVnd).toBe('0');
    expect(forecast.totals.totalTetAccrualVnd).toBe('0');
    expect(forecast.totals.totalTetPayoutCliffVnd).toBe('0');

    const sim = await o.query<HrBudgetSimulateHireResult>(o.owner, 'hr.budget.simulate_hire', {
      legalEntityId: o.legalEntityId,
      month: '2026-10',
      monthlyGrossVnd: '5000.00',
      count: 2,
      includeUnionFee: true,
      includeTetAccrual: true,
    });
    expect(sim.currency).toBe('USD');
    expect(sim.localizationPack).toBe('global');
    expect(sim.cashReserveSource).toBe('finance_ledger');
    expect(sim.cashReserveVnd).toBe('120000.00');
    expect(sim.simulation.perHireEmployerBurdenVnd).toBe('0');
    expect(sim.simulation.perHireTetAccrualVnd).toBe('0');
    expect(sim.simulation.unionFeeEmployerVnd).toBe('0');
    expect(sim.simulation.effectiveBurdenRatePct).toBe('0.00');
    expect(sim.simulation.incrementalMonthlyCashCostVnd).toBe('10000.00');

    // Graceful fallback when Finance app is disabled in tenant.apps_off.
    await adminPool.query(
      `UPDATE ludy_kernel.tenant SET apps_off = ARRAY['finance'] WHERE org_id = $1`,
      [o.orgId],
    );
    const fallbackForecast = await o.query<HrBudgetForecastResult>(
      o.owner,
      'hr.budget.forecast.get',
      {
        legalEntityId: o.legalEntityId,
        startMonth: '2026-10',
        horizonMonths: 6,
      },
    );
    expect(fallbackForecast.revenueBridge.financeAppEnabled).toBe(false);
    expect(fallbackForecast.revenueBridge.revenueSource).toBe('manual_target');
    expect(fallbackForecast.revenueBridge.monthlyRevenueVnd).toBe('40000.00');
  });

  it('preserves 100% Vietnam (vn/VND/tt133) payroll, GL, budget, Vy watch parity and refuses global-only endpoints on VN orgs', async () => {
    const vn = await setupOrg('vn-parity');
    await vn.exec<HrWritten>(vn.owner, 'hr.payroll.employee.add', {
      legalEntityId: vn.legalEntityId,
      displayName: 'Nguyen Van Binh',
      bankCode: 'VCB',
      accountNumber: '190388442211',
      employment: {
        effectiveFrom: '2026-01-01',
        contractType: 'indefinite',
        baseWage: '20000000',
        region: 'I',
      },
    });

    const vnRun = await vn.exec<HrRunWritten>(vn.owner, 'hr.payroll.run.open', { month: '2026-10' });
    const vnSheet = await vn.query<HrRunSheet>(vn.owner, 'hr.payroll.run.sheet', { runId: vnRun.runId });
    expect(vnSheet.run.currency).toBe('VND');
    expect(vnSheet.run.localizationPack).toBe('vn');
    expect(Number(vnSheet.lines[0]?.figures?.employeeInsurance ?? '0')).toBeGreaterThan(0);
    expect(Number(vnSheet.lines[0]?.figures?.employerInsurance ?? '0')).toBeGreaterThan(0);

    // VN org never receives Global Mode Vy watches.
    const vnFeed = await vn.query<HrActionFeedResult>(vn.owner, 'hr.action_feed', {});
    expect(vnFeed.items.some((i) => i.id === 'global-payroll-draft-open')).toBe(false);
    expect(vnFeed.items.some((i) => i.id === 'global-payroll-missing-payout-details')).toBe(false);
    expect(vnFeed.items.some((i) => i.id === 'draft-payroll-runs')).toBe(true);

    // VN org refused on global-only Ly brief and generic CSV export.
    await expect(
      vn.query(vn.owner, 'hr.globalPayroll.brief.read', { runId: vnRun.runId }),
    ).rejects.toMatchObject({ code: 'HR_GLOBAL_PAYROLL_ONLY', status: 422 });

    await vn.exec(vn.owner, 'hr.payroll.run.approve', {
      runId: vnRun.runId,
      fingerprint: vnSheet.fingerprint,
      acceptFlags: true,
    });
    await expect(
      vn.query(vn.owner, 'hr.payroll.bank_file.exportCsv', { runId: vnRun.runId }, asMfa(vn.owner)),
    ).rejects.toMatchObject({ code: 'HR_BANK_CSV_GLOBAL_ONLY', status: 422 });

    // VN org TT133 posting still succeeds cleanly.
    const vnReq = await vn.exec<{ proposalId: string }>(
      vn.admin,
      'kernel.proposal.request',
      { command: 'finance.payroll_posting.record', input: { runId: vnRun.runId } },
      asUser(vn.admin),
    );
    const vnInbox = await vn.query<{ revision: number }>(vn.owner, 'kernel.inbox.get', {
      id: vnReq.proposalId,
    });
    const vnPosted = await vn.exec<{ journalEntryId: string }>(
      vn.owner,
      'kernel.proposal.approve',
      { id: vnReq.proposalId, revision: vnInbox.revision },
    );
    const vnGlCount = await adminPool.query<{ c: string }>(
      `SELECT count(*)::text AS c FROM ludy_finance.journal_line WHERE org_id = $1 AND entry_id = $2`,
      [vn.orgId, vnPosted.journalEntryId],
    );
    expect(Number(vnGlCount.rows[0]?.c ?? 0)).toBeGreaterThan(2);

    // VN org budget forecast keeps VN employer burden > 0.
    const vnForecast = await vn.query<HrBudgetForecastResult>(vn.owner, 'hr.budget.forecast.get', {
      legalEntityId: vn.legalEntityId,
      startMonth: '2026-10',
      horizonMonths: 6,
    });
    expect(vnForecast.currency).toBe('VND');
    expect(vnForecast.localizationPack).toBe('vn');
    expect(Number(vnForecast.totals.totalEmployerBurdenVnd)).toBeGreaterThan(0);
  });

  it('preserves USD minor-unit cents across 13th-month, per-worked-day allowances, attendance bonus, offboarding settlement, branch allocation, and skips BHXH leave on Global run approval', async () => {
    // 1. USD 13th-month salary preserves cents (5000 * 7 / 12 = 2916.67, not 2917).
    const thirteenthUsd = calculateThirteenthMonthSalary({
      baseWage: '5000.00',
      workedMonths: 7,
      minorUnits: 2,
    });
    expect(thirteenthUsd.amount).toBe('2916.67');

    // 2. USD per-worked-day allowance (7 * 21.5 = 150.50) & attendance bonus (50.50) preserve cents.
    const perDayUsd = calculatePerWorkedDayAllowance({
      code: 'other',
      dailyRate: '7.00',
      workedDays: '21.5',
      month: '2026-10',
      minorUnits: 2,
    });
    expect(perDayUsd.amount).toBe('150.50');

    const bonusUsd = evaluateAttendanceBonusPolicy(
      {
        bonusAmount: '50.50',
        maxLateCount: 1,
        maxEarlyLeaveCount: 1,
        maxUnpaidLeaveDays: '0',
        minWorkedDays: '20',
        allowMissingCheckout: false,
        minorUnits: 2,
      },
      {
        lateCount: 0,
        earlyLeaveCount: 0,
        unpaidLeaveDays: '0',
        workedDays: '22',
        missingCheckoutCount: 0,
      },
    );
    expect(bonusUsd.qualified).toBe(true);
    expect(bonusUsd.awardedAmount).toBe('50.50');

    // 3. Global offboarding settlement preserves USD cents (5000/26 * 5 = 961.54) and skips VN severance formula.
    const globalSettlement = computeOffboardingSettlementFromData({
      termsAsc: [{ effective_from: '2024-01-01', base_wage: '5000.00' }],
      leaveRows: [{ month: '2026-01', kind: 'annual_leave', days: '7', approved: true }],
      payLines: [],
      endedOn: '2026-12-31',
      today: '2026-12-31',
      localizationPack: 'global',
      minorUnits: 2,
    });
    expect(globalSettlement.unusedLeaveDays).toBe('5');
    expect(globalSettlement.estimatedLeavePayoutAmount).toBe('961.54');
    expect(globalSettlement.severanceEligible).toBe(false);
    expect(globalSettlement.severanceReason).toBe('not_applicable');
    expect(globalSettlement.severanceAmount).toBe('0');

    // 4. USD branch cost allocation splits cents with exact 0 drift.
    const branchAlloc = computeBranchAllocationPure(
      [
        {
          employeeId: 'emp-usd-1',
          homeLocationId: 'loc-a',
          grossVnd: '100.01',
          employerBhxhVnd: '0',
          employerBhytVnd: '0',
          employerBhtnVnd: '0',
          employerUnionVnd: '0',
          overtimeVnd: '0',
          attendanceBonusVnd: '0',
          perDayAllowanceVnd: '0',
          netVnd: '100.01',
          employerCostVnd: '100.01',
          hoursByLocation: new Map([
            ['loc-a', money('1')],
            ['loc-b', money('2')],
          ]),
        },
      ],
      2,
    );
    expect(branchAlloc.runEmployerCostVnd).toBe('100.01');
    expect(branchAlloc.reconciliationDriftVnd).toBe('0');
    const bucketSum = branchAlloc.buckets.reduce(
      (acc, b) => acc.plus(money(b.employerCostVnd)),
      money('0'),
    );
    expect(bucketSum.toFixed(2)).toBe('100.01');

    // 5. Approved sickness_bhxh leave entry on a Global employee does not block Global run calculation or approval,
    // and approving a USD run with cents freezes branch cost allocations preserving exact cents & 0 drift on read.
    const o = await setupOrg(
      'us-sick-leave',
      { countryCode: 'US', localizationPack: 'global', baseCurrency: 'USD' },
      'us_gaap',
    );
    const locId = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.work_location (org_id, id, legal_entity_id, code, name, created_by)
       VALUES ($1, $2, $3, 'NYC', 'New York HQ', $4)`,
      [o.orgId, locId, o.legalEntityId, o.owner],
    );
    const emp = await o.exec<HrWritten>(o.owner, 'hr.payroll.employee.add', {
      legalEntityId: o.legalEntityId,
      homeLocationId: locId,
      displayName: 'Global Sick Leave Tester',
      employment: {
        effectiveFrom: '2026-01-01',
        contractType: 'indefinite',
        baseWage: '5000.75',
        region: 'I',
      },
    });
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_leave_entry (org_id, employee_id, month, kind, days, approved, created_by)
       VALUES ($1, $2, '2026-10', 'sickness_bhxh', 2, true, $3)`,
      [o.orgId, emp.employeeId, o.owner],
    );
    const run = await o.exec<HrRunWritten>(o.owner, 'hr.payroll.run.open', { month: '2026-10' });
    const sheet = await o.query<HrRunSheet>(o.owner, 'hr.payroll.run.sheet', { runId: run.runId });
    expect(sheet.lines[0]?.status).toBe('calculated');
    await expect(
      o.exec(o.owner, 'hr.payroll.run.approve', {
        runId: run.runId,
        fingerprint: sheet.fingerprint,
        acceptFlags: true,
      }),
    ).resolves.toBeDefined();

    const branchReport = await o.query<{
      frozen: boolean;
      branches: Array<{ grossVnd: string; employerCostVnd: string }>;
      totals: { grossVnd: string; employerCostVnd: string; runEmployerCostVnd: string; reconciliationDriftVnd: string };
    }>(o.owner, 'hr.payroll.branch_cost.get', { runId: run.runId, lang: 'en' });
    expect(branchReport.frozen).toBe(true);
    expect(branchReport.branches[0]?.grossVnd).toBe('5000.75');
    expect(branchReport.branches[0]?.employerCostVnd).toBe('5000.75');
    expect(branchReport.totals.employerCostVnd).toBe('5000.75');
    expect(branchReport.totals.runEmployerCostVnd).toBe('5000.75');
    expect(branchReport.totals.reconciliationDriftVnd).toBe('0');

    // 6. USD 13th-month preview matches apply_thirteenth_month to the cent (5000 * 7 / 12 = 2916.67).
    const emp13 = await o.exec<HrWritten>(o.owner, 'hr.payroll.employee.add', {
      legalEntityId: o.legalEntityId,
      displayName: 'USD Thirteenth Tester',
      employment: {
        effectiveFrom: '2026-01-01',
        contractType: 'indefinite',
        baseWage: '5000.00',
        region: 'I',
      },
    });
    const run13 = await o.exec<HrRunWritten>(o.owner, 'hr.payroll.run.open', { month: '2026-11' });
    const sheet13Before = await o.query<HrRunSheet>(o.owner, 'hr.payroll.run.sheet', { runId: run13.runId });
    const line13 = sheet13Before.lines.find((l) => l.employeeId === emp13.employeeId)!;
    const prev13 = await o.query<{
      currency?: string;
      rows: Array<{ lineId: string; amount: string }>;
    }>(o.owner, 'hr.payroll.run.thirteenth_month_preview', {
      runId: run13.runId,
      year: 2026,
      rows: [{ lineId: line13.id, workedMonths: '7' }],
    });
    expect(prev13.currency).toBe('USD');
    const prev13Row = prev13.rows.find((r) => r.lineId === line13.id)!;
    expect(prev13Row.amount).toBe('2916.67');

    await o.exec(o.owner, 'hr.payroll.run.apply_thirteenth_month', {
      runId: run13.runId,
      year: 2026,
      mode: 'replace',
      rows: [{ lineId: line13.id, workedMonths: '7' }],
    });
    const sheet13After = await o.query<HrRunSheet>(o.owner, 'hr.payroll.run.sheet', { runId: run13.runId });
    const appliedLine13 = sheet13After.lines.find((l) => l.id === line13.id)!;
    expect(appliedLine13.inputs.bonus).toBe(prev13Row.amount);

    // 7. Switching tenant localization_pack between run approval and payment approval preserves the run's stamped pack.
    const vnSwitch = await setupOrg('vn-pack-switch');
    await vnSwitch.exec<HrWritten>(vnSwitch.owner, 'hr.payroll.employee.add', {
      legalEntityId: vnSwitch.legalEntityId,
      displayName: 'VN Pack Switch Staff',
      employment: {
        effectiveFrom: '2026-01-01',
        contractType: 'indefinite',
        baseWage: '10000000',
        region: 'I',
      },
    });
    const vnSwitchRun = await vnSwitch.exec<HrRunWritten>(vnSwitch.owner, 'hr.payroll.run.open', { month: '2026-10' });
    const vnSwitchSheet = await vnSwitch.query<HrRunSheet>(vnSwitch.owner, 'hr.payroll.run.sheet', {
      runId: vnSwitchRun.runId,
    });
    await vnSwitch.exec(vnSwitch.owner, 'hr.payroll.run.approve', {
      runId: vnSwitchRun.runId,
      fingerprint: vnSwitchSheet.fingerprint,
      acceptFlags: true,
    });
    // Post the approved VN run before switching the tenant pack and recording its payment voucher.
    const vnSwitchPostReq = await vnSwitch.exec<{ proposalId: string }>(
      vnSwitch.admin,
      'kernel.proposal.request',
      { command: 'finance.payroll_posting.record', input: { runId: vnSwitchRun.runId } },
      asUser(vnSwitch.admin),
    );
    const vnSwitchPostInbox = await vnSwitch.query<{ revision: number }>(vnSwitch.owner, 'kernel.inbox.get', {
      id: vnSwitchPostReq.proposalId,
    });
    await vnSwitch.exec(vnSwitch.owner, 'kernel.proposal.approve', {
      id: vnSwitchPostReq.proposalId,
      revision: vnSwitchPostInbox.revision,
    });
    // Switch VND tenant from vn -> global after posting, then request & approve payment proposal.
    await adminPool.query(
      `UPDATE ludy_kernel.tenant SET localization_pack = 'global' WHERE org_id = $1`,
      [vnSwitch.orgId],
    );
    const payReq = await vnSwitch.exec<{ proposalId: string }>(
      vnSwitch.admin,
      'kernel.proposal.request',
      {
        command: 'finance.payroll_payment.record',
        input: {
          runId: vnSwitchRun.runId,
          kind: 'net_pay',
          type: 'bank_debit',
          date: '2026-11-05',
          cashAccount: '112',
        },
      },
      asUser(vnSwitch.admin),
    );
    const payInbox = await vnSwitch.query<{ revision: number }>(vnSwitch.owner, 'kernel.inbox.get', {
      id: payReq.proposalId,
    });
    await expect(
      vnSwitch.exec(vnSwitch.owner, 'kernel.proposal.approve', {
        id: payReq.proposalId,
        revision: payInbox.revision,
      }),
    ).resolves.toBeDefined();

    // 8. KWD (3 minor units) preserves 3 decimals across 13th-month apply, attendance bonus sync, and offboarding settlement sync.
    const kwOrg = await setupOrg(
      'kw-3dec',
      { countryCode: 'KW', localizationPack: 'global', baseCurrency: 'KWD' },
      'ifrs_sme',
    );
    const kwEmp = await kwOrg.exec<HrWritten>(kwOrg.owner, 'hr.payroll.employee.add', {
      legalEntityId: kwOrg.legalEntityId,
      displayName: 'Kuwait Precision Staff',
      employment: {
        effectiveFrom: '2026-01-01',
        contractType: 'indefinite',
        baseWage: '1000.00',
        region: 'I',
      },
    });
    const kwRun = await kwOrg.exec<HrRunWritten>(kwOrg.owner, 'hr.payroll.run.open', { month: '2026-10' });
    const kwSheet = await kwOrg.query<HrRunSheet>(kwOrg.owner, 'hr.payroll.run.sheet', { runId: kwRun.runId });
    const kwLine = kwSheet.lines[0]!;

    // 8a. 13th-month apply with KWD 3 decimals (1000 * 7 / 12 = 583.333 KWD).
    await kwOrg.exec(kwOrg.owner, 'hr.payroll.run.apply_thirteenth_month', {
      runId: kwRun.runId,
      year: 2026,
      mode: 'replace',
      rows: [{ lineId: kwLine.id, workedMonths: '7' }],
    });
    const kwAfter13 = await kwOrg.query<HrRunSheet>(kwOrg.owner, 'hr.payroll.run.sheet', { runId: kwRun.runId });
    expect(kwAfter13.lines[0]?.inputs.bonus).toBe('583.333');

    // 8b. Attendance bonus sync with KWD 3 decimals (50.25 -> '50.250' KWD).
    await kwOrg.exec(kwOrg.owner, 'hr.payroll.attendance_bonus_policy.create', {
      legalEntityId: kwOrg.legalEntityId,
      name: 'KWD Punctuality',
      bonusAmount: '50.25',
      maxLateCount: 31,
      maxEarlyLeaveCount: 31,
      maxUnpaidLeaveDays: '31',
      minWorkedDays: '1',
      allowMissingCheckout: false,
      effectiveFrom: '2026-01-01',
    });
    await adminPool.query(
      `INSERT INTO ludy_hr.attendance_log
         (org_id, legal_entity_id, employee_id, work_date, checked_in_at, checked_out_at, check_in_method, worked_minutes, status)
       VALUES ($1, $2, $3, '2026-10-05', '2026-10-05T08:00:00Z', '2026-10-05T17:00:00Z', 'web', 480, 'present')`,
      [kwOrg.orgId, kwOrg.legalEntityId, kwEmp.employeeId],
    );
    await kwOrg.exec(kwOrg.owner, 'hr.payroll.run.sync_attendance_pay', { runId: kwRun.runId });
    const kwAfterBonus = await kwOrg.query<HrRunSheet>(kwOrg.owner, 'hr.payroll.run.sheet', { runId: kwRun.runId });
    expect(kwAfterBonus.lines[0]?.inputs.attendanceBonus).toBe('50.250');

    // 8c. Offboarding settlement sync with KWD 3 decimals (1000 / 26 * 10 = 384.615 KWD, 0 VN severance).
    const kwSettlement = await kwOrg.exec<{
      syncedUnusedLeaveAmount: string;
      syncedSeveranceAmount: string;
    }>(kwOrg.owner, 'hr.offboarding.sync_final_settlement', {
      employeeId: kwEmp.employeeId,
      payrollRunId: kwRun.runId,
      endedOn: '2026-10-31',
    });
    expect(kwSettlement.syncedUnusedLeaveAmount).toBe('384.615');
    expect(kwSettlement.syncedSeveranceAmount).toBe('0');

    // 8d. KWD 3-decimal line.inputs.set (retroPay, advance) succeeds cleanly.
    await kwOrg.exec(kwOrg.owner, 'hr.payroll.line.inputs.set', {
      lineId: kwLine.id,
      inputs: {
        retroPay: '1.234',
        advance: '2.345',
      },
    });
    const kwAfterEdit = await kwOrg.query<HrRunSheet>(kwOrg.owner, 'hr.payroll.run.sheet', { runId: kwRun.runId });
    expect(kwAfterEdit.lines[0]?.inputs.retroPay).toBe('1.234');
    expect(kwAfterEdit.lines[0]?.inputs.advance).toBe('2.345');

    // 9. VND-only sales commission sync is refused on USD runs (422) and does not block USD run approval.
    await expect(
      o.exec(o.owner, 'hr.commission.sync_payroll', {
        legalEntityId: o.legalEntityId,
        periodMonth: '2026-11',
        runId: run13.runId,
      }),
    ).rejects.toMatchObject({ code: 'HR_POSTING_REQUIRES_VND', status: 422 });

    // 10. Vietnam payslip PDF itemizes overtime, night work, allowances, and expense reimbursement so rows add up to net.
    const vnPdfOrg = await setupOrg('vn-pdf-itemized');
    await vnPdfOrg.exec<HrWritten>(vnPdfOrg.owner, 'hr.payroll.employee.add', {
      legalEntityId: vnPdfOrg.legalEntityId,
      displayName: 'Le Minh Tuan',
      employment: {
        effectiveFrom: '2026-01-01',
        contractType: 'indefinite',
        baseWage: '20000000',
        region: 'I',
      },
    });
    const vnPdfRun = await vnPdfOrg.exec<HrRunWritten>(vnPdfOrg.owner, 'hr.payroll.run.open', { month: '2026-10' });
    const vnPdfSheet0 = await vnPdfOrg.query<HrRunSheet>(vnPdfOrg.owner, 'hr.payroll.run.sheet', { runId: vnPdfRun.runId });
    const vnPdfLineId = vnPdfSheet0.lines[0]!.id;
    await vnPdfOrg.exec(vnPdfOrg.owner, 'hr.payroll.line.inputs.set', {
      lineId: vnPdfLineId,
      inputs: {
        allowances: [{ label: 'Lunch', amount: '730000', type: 'meal_cash', namedInContract: false }],
        overtime: [{ dayKind: 'normal_day', night: false, hours: '4' }],
        nightHours: '3',
        expenseReimbursement: '500000',
      },
    });
    const vnPdfLine = (
      await adminPool.query<{
        gross: string;
        employee_insurance: string;
        pit: string;
        net: string;
        breakdown: Record<string, unknown>;
      }>(
        `SELECT gross::text, employee_insurance::text, pit::text, net::text, breakdown
         FROM ludy_hr.payroll_line WHERE org_id = $1 AND id = $2`,
        [vnPdfOrg.orgId, vnPdfLineId],
      )
    ).rows[0]!;
    const itemized = buildVietnamPayslipRows({
      lineId: vnPdfLineId,
      runId: vnPdfRun.runId!,
      month: '2026-10',
      status: 'draft',
      workingDays: '22',
      currency: 'VND',
      localizationPack: 'vn',
      employerName: 'VN Co',
      employeeName: 'Le Minh Tuan',
      gross: vnPdfLine.gross,
      employeeInsurance: vnPdfLine.employee_insurance,
      pit: vnPdfLine.pit,
      net: vnPdfLine.net,
      breakdown: vnPdfLine.breakdown,
    });
    expect(itemized.earnings.some((r) => r.label.includes('Lunch'))).toBe(true);
    expect(itemized.earnings.some((r) => r.label.includes('làm thêm giờ'))).toBe(true);
    expect(itemized.earnings.some((r) => r.label.includes('ban đêm'))).toBe(true);
    expect(itemized.reimbursements).toHaveLength(1);
    const earnSum = itemized.earnings.reduce((acc, r) => acc.plus(money(r.amount)), money('0'));
    const dedSum = itemized.deductions.reduce((acc, r) => acc.plus(money(r.amount)), money('0'));
    const reimbSum = itemized.reimbursements.reduce((acc, r) => acc.plus(money(r.amount)), money('0'));
    expect(earnSum.equals(money(vnPdfLine.gross))).toBe(true);
    expect(earnSum.minus(dedSum).plus(reimbSum).equals(money(vnPdfLine.net))).toBe(true);

    const vnPdfRes = await vnPdfOrg.query<HrPayslipPdfResult>(vnPdfOrg.owner, 'hr.payroll.line.payslipPdf', {
      lineId: vnPdfLineId,
    });
    expect(vnPdfRes.filename).toMatch(/^phieu-luong-2026-10-.*\.pdf$/);
    expect(Buffer.from(vnPdfRes.pdfBase64, 'base64').subarray(0, 8).toString('ascii')).toBe('%PDF-1.7');
  });

  it('rejects global payroll runApprove with HR_RUN_STALE when voluntary deduction rules change with identical net total (#11833)', async () => {
    const o = await setupOrg(
      'us-stale-rules',
      { countryCode: 'US', localizationPack: 'global', baseCurrency: 'USD' },
      'us_gaap',
    );

    await o.exec<HrWritten>(o.owner, 'hr.payroll.employee.add', {
      legalEntityId: o.legalEntityId,
      displayName: 'Staleness Check Staff',
      employment: {
        effectiveFrom: '2026-01-01',
        contractType: 'indefinite',
        baseWage: '5000.00',
        region: 'I',
      },
    });

    const ruleA = await o.exec<{ ruleId: string }>(o.owner, 'hr.globalDeduction.rule.upsert', {
      legalEntityId: o.legalEntityId,
      code: 'DENTAL',
      label: 'Dental Plan',
      kind: 'benefit_deduction',
      calcMode: 'flat',
      flatAmount: '10.00',
      appliesToAll: true,
    });
    const ruleB = await o.exec<{ ruleId: string }>(o.owner, 'hr.globalDeduction.rule.upsert', {
      legalEntityId: o.legalEntityId,
      code: 'VISION',
      label: 'Vision Plan',
      kind: 'benefit_deduction',
      calcMode: 'flat',
      flatAmount: '20.00',
      appliesToAll: true,
    });

    const run = await o.exec<HrRunWritten>(o.owner, 'hr.payroll.run.open', { month: '2026-10' });
    const initialSheet = await o.query<HrRunSheet>(o.owner, 'hr.payroll.run.sheet', { runId: run.runId });
    expect(initialSheet.lines).toHaveLength(1);
    expect(money(initialSheet.lines[0]!.figures!.net).equals(money('4970.00'))).toBe(true);

    // Swap 10 + 20 USD -> 15 + 15 USD: identical total deduction (30.00 USD) and identical net (4970.00 USD).
    await o.exec(o.owner, 'hr.globalDeduction.rule.upsert', {
      id: ruleA.ruleId,
      legalEntityId: o.legalEntityId,
      code: 'DENTAL',
      label: 'Dental Plan',
      kind: 'benefit_deduction',
      calcMode: 'flat',
      flatAmount: '15.00',
      appliesToAll: true,
    });
    await o.exec(o.owner, 'hr.globalDeduction.rule.upsert', {
      id: ruleB.ruleId,
      legalEntityId: o.legalEntityId,
      code: 'VISION',
      label: 'Vision Plan',
      kind: 'benefit_deduction',
      calcMode: 'flat',
      flatAmount: '15.00',
      appliesToAll: true,
    });

    // Approving without recalculation must fail with HR_RUN_STALE (409) even though net total is unchanged.
    await expect(
      o.exec(o.owner, 'hr.payroll.run.approve', {
        runId: run.runId,
        fingerprint: initialSheet.fingerprint,
        acceptFlags: true,
      }),
    ).rejects.toMatchObject({ code: 'HR_RUN_STALE', status: 409 });

    // Recalculate so stored breakdown reflects 15 + 15 USD; approving with the old sheet fingerprint must fail with HR_RUN_CHANGED.
    await o.exec(o.owner, 'hr.payroll.run.recalculate', { runId: run.runId });
    await expect(
      o.exec(o.owner, 'hr.payroll.run.approve', {
        runId: run.runId,
        fingerprint: initialSheet.fingerprint,
        acceptFlags: true,
      }),
    ).rejects.toMatchObject({ code: 'HR_RUN_CHANGED', status: 409 });

    // Renaming a rule label with identical amount also triggers HR_RUN_STALE until recalculated.
    const midSheet = await o.query<HrRunSheet>(o.owner, 'hr.payroll.run.sheet', { runId: run.runId });
    await o.exec(o.owner, 'hr.globalDeduction.rule.upsert', {
      id: ruleA.ruleId,
      legalEntityId: o.legalEntityId,
      code: 'DENTAL',
      label: 'Dental Plus Plan',
      kind: 'benefit_deduction',
      calcMode: 'flat',
      flatAmount: '15.00',
      appliesToAll: true,
    });
    await expect(
      o.exec(o.owner, 'hr.payroll.run.approve', {
        runId: run.runId,
        fingerprint: midSheet.fingerprint,
        acceptFlags: true,
      }),
    ).rejects.toMatchObject({ code: 'HR_RUN_STALE', status: 409 });

    // After recalculating and reviewing the updated sheet with unchanged rules, approval succeeds.
    await o.exec(o.owner, 'hr.payroll.run.recalculate', { runId: run.runId });
    const finalSheet = await o.query<HrRunSheet>(o.owner, 'hr.payroll.run.sheet', { runId: run.runId });
    expect(money(finalSheet.lines[0]!.figures!.net).equals(money('4970.00'))).toBe(true);
    await expect(
      o.exec<HrRunWritten>(o.owner, 'hr.payroll.run.approve', {
        runId: run.runId,
        fingerprint: finalSheet.fingerprint,
        acceptFlags: true,
      }),
    ).resolves.toMatchObject({ runId: run.runId });
  });
});
