// SPDX-License-Identifier: AGPL-3.0-only
// Stage 28B S28B-1 PostgreSQL 17 DB integration tests (#8929):
// Unified /hr/my Self-Service Hub (`hr.self.hub.read`), MoM payslip variance engine (decimal.js),
// annual 03/TNCN & 08/UQ-QTT-TNCN summary, presence-only onboarding/profile readiness (zero unsealing),
// RBAC/tenant/cross-employee/PDPL isolation, kill-switch & budget fallback, and zero-PII metered Ly explainer.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { sql } from 'kysely';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AiBudgetExhaustedError, explainSelfPayslipVarianceWithLy, metered } from '@ludy/agent';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import {
  createOrg,
  kernelCommands,
  kernelQueries,
  upsertIdentity,
} from '@ludy/kernel';
import type {
  HrPitFinalizationListResult,
  HrRunSheet,
  HrRunWritten,
  HrSelfHubAiStatusResult,
  HrSelfHubReadResult,
  HrSelfPayslipVarianceExplainResult,
  HrWritten,
} from '@ludy/kernel-contract';
import {
  CredentialVault,
  Runtime,
  SUBJECT_WRAP_INFO,
  SubjectVault,
  parseVaultKey,
  type Actor,
} from '@ludy/kernel-runtime';
import { money, toMoney } from '@ludy/l10n-vn';
import { DECLARATION_NOT_SENT, hrCommands, hrQueries, selfHubRead } from '@ludy/mod-hr';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import {
  hrSelfHubAi,
  runHrSelfPayslipVarianceExplainWithLy,
  type HrSelfHubAiPorts,
} from '../src/hr-self-hub-ai.ts';
import { createSessionStatusSource } from '../src/sessions.ts';
import { TEST_MANIFESTS } from './manifests.ts';

// Every shipped payroll rule starts as `commentary` until accountant #61 confirms it (#2535);
// confirm the in-memory rule copies for this test so `hr.payroll.run.approve` can freeze runs.
vi.mock('@ludy/l10n-vn', async (importOriginal) => {
  const real = await importOriginal<typeof import('@ludy/l10n-vn')>();
  return {
    ...real,
    PAYROLL_RULES: real.PAYROLL_RULES.map((row) => ({ ...row, status: 'confirmed' as const })),
  };
});

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const RAW_CCCD_A = '079095001234';
const RAW_TAX_A = '8012345678';
const RAW_BHXH_A = '7920123456';
const RAW_BANK_A = '19038888999901';
const CERT_REF_A = 'CT03-2026-S28B-0001';
const CERT_REF_B = 'CT03-2026-S28B-0002';

suite('HR Stage 28B S28B-1 Unified /hr/my Self-Service Hub & Ly Variance Explainer (#8929)', () => {
  const dbName = `ludy_test_hr28b_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let appUrl = '';
  let adminPool: pg.Pool;
  let appPool: pg.Pool;
  let rt: Runtime;

  const root = parseVaultKey(randomBytes(32).toString('base64'));
  const subjectVault = new SubjectVault(
    new CredentialVault([root]).deriveKeys(SUBJECT_WRAP_INFO),
  );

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

  beforeAll(async () => {
    const rootPool = new pg.Pool({ connectionString: ADMIN });
    await rootPool.query(`CREATE DATABASE ${dbName}`);
    await rootPool.end();

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'app_pw', ludy_worker: 'worker_pw' });

    const appUrlObj = new URL(adminUrl);
    appUrlObj.username = 'ludy_app';
    appUrlObj.password = 'app_pw';
    appUrl = appUrlObj.toString();

    adminPool = createPool({ connectionString: adminUrl, max: 2, resetOnRelease: false });
    appPool = createPool({ connectionString: appUrl, max: 4 });

    rt = new Runtime(createDb(appPool), {
      manifests: TEST_MANIFESTS,
      sessions: createSessionStatusSource('off'),
      subjectVault,
      readAuditKey: randomBytes(32),
      stepUp: 'required',
    }).register({
      commands: [...kernelCommands, ...hrCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...hrQueries],
    });
  }, 120_000);

  afterAll(async () => {
    await Promise.all([adminPool?.end(), appPool?.end()]);
    if (!ADMIN) return;
    const rootPool = new pg.Pool({ connectionString: ADMIN });
    await rootPool.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await rootPool.end();
  });

  async function setupOrg() {
    const tag = randomUUID().slice(0, 8);
    const db = createDb(appPool);
    const person = (role: string, name: string) =>
      upsertIdentity(db, {
        issuer: 'hr28b',
        subject: `${role}-${tag}`,
        email: `${role}-${tag}@hr28b.test`,
        name,
      });

    const owner = await person('owner', 'Chủ Doanh Nghiệp 28B');
    const staffA = await person('staffA', 'Nguyễn Văn An S28B');
    const staffB = await person('staffB', 'Trần Thị Bình S28B');
    const unlinked = await person('unlinked', 'Lê Chưa Liên Kết');
    const viewer = await person('viewer', 'Người Xem 28B');

    const { orgId } = await createOrg(rt, asUser(owner), `Cty S28B ${tag}`);
    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'member'),
              ($1, $3, 'member'),
              ($1, $4, 'member'),
              ($1, $5, 'viewer')`,
      [orgId, staffA, staffB, unlinked, viewer],
    );

    const exec = <T>(
      userId: string,
      command: string,
      input: unknown,
      actor: Actor = asUser(userId),
    ) => rt.execute<T>(command, input, { actor, orgId, idempotencyKey: randomUUID() });

    const query = <T>(userId: string, q: string, input: unknown) =>
      rt.query<T>(q, input, { actor: asUser(userId), orgId });

    return { orgId, owner, staffA, staffB, unlinked, viewer, exec, query };
  }

  it('computes exact MoM variance, annual 03/TNCN YTD, presence-only readiness, enforces isolation, and runs zero-PII Ly explainer', async () => {
    const o = await setupOrg();
    const otherOrg = await setupOrg();

    // 1. RBAC: viewer denied 403 on all self hub endpoints
    await expect(o.query(o.viewer, 'hr.self.hub.read', { taxYear: 2026 })).rejects.toMatchObject({
      status: 403,
    });
    await expect(o.query(o.viewer, 'hr.self.hub.ai_status', {})).rejects.toMatchObject({
      status: 403,
    });
    await expect(
      o.exec(o.viewer, 'hr.self.hub.ai_audit', {
        taxYear: 2026,
        hasComparison: false,
        aiMode: 'off',
        driverCount: 0,
      }),
    ).rejects.toMatchObject({ status: 403 });

    // 2. Unlinked member receives clean empty state with zero org data
    const unlinkedHub = await o.query<HrSelfHubReadResult>(o.unlinked, 'hr.self.hub.read', {
      taxYear: 2026,
    });
    expect(unlinkedHub.linked).toBe(false);
    expect(unlinkedHub.taxYear).toBe(2026);
    expect(unlinkedHub.payslipVariance).toBeNull();
    expect(unlinkedHub.pitSummary).toBeNull();
    expect(unlinkedHub.onboardingProfile).toBeNull();
    expect(unlinkedHub.readiness).toEqual({
      scorePct: 0,
      pendingActionCount: 0,
      actionItems: [],
    });

    // Create Staff A (all 4 sealed identifiers present) and Staff B (partial sealed identifiers)
    const empA = await o.exec<HrWritten>(o.owner, 'hr.payroll.employee.add', {
      displayName: 'Nguyễn Văn An S28B',
      identityNumber: RAW_CCCD_A,
      taxCode: RAW_TAX_A,
      insuranceNumber: RAW_BHXH_A,
      bankCode: 'TCB',
      accountNumber: RAW_BANK_A,
      employment: {
        effectiveFrom: '2025-01-01',
        contractType: 'indefinite',
        region: 'I',
        baseWage: '20000000',
        payFunction: 'admin',
      },
    });
    const empB = await o.exec<HrWritten>(o.owner, 'hr.payroll.employee.add', {
      displayName: 'Trần Thị Bình S28B',
      employment: {
        effectiveFrom: '2025-01-01',
        contractType: 'indefinite',
        region: 'I',
        baseWage: '15000000',
        payFunction: 'admin',
      },
    });
    await o.exec(o.owner, 'hr.payroll.employee.link_member', {
      employeeId: empA.employeeId!,
      userId: o.staffA,
    });
    await o.exec(o.owner, 'hr.payroll.employee.link_member', {
      employeeId: empB.employeeId!,
      userId: o.staffB,
    });

    // Open & approve 2026-09 payroll run (baseline month; >= 2026-07 so all 2026 rules including pit_meal_cash_cap are in force)
    const runSep = await o.exec<HrRunWritten>(o.owner, 'hr.payroll.run.open', { month: '2026-09' });
    const sepSheet = await o.query<HrRunSheet>(o.owner, 'hr.payroll.run.sheet', {
      runId: runSep.runId,
    });
    const sepLineA = sepSheet.lines.find((l) => l.employeeId === empA.employeeId)!;
    await o.exec(
      o.owner,
      'hr.payroll.run.approve',
      { runId: runSep.runId, fingerprint: sepSheet.fingerprint, acceptFlags: true },
      asMfa(o.owner),
    );
    await o.exec(o.owner, 'hr.payslip.publish', { runId: runSep.runId });

    // Open & customize 2026-10 payroll run for Staff A (OT + bonus + allowance + advance + expenseReimbursement)
    // while leaving Staff B unchanged so Staff B produces direction='flat' & drivers=['net_unchanged'].
    const runOct = await o.exec<HrRunWritten>(o.owner, 'hr.payroll.run.open', { month: '2026-10' });
    const octSheetBefore = await o.query<HrRunSheet>(o.owner, 'hr.payroll.run.sheet', {
      runId: runOct.runId,
    });
    const octLineA = octSheetBefore.lines.find((l) => l.employeeId === empA.employeeId)!;
    await o.exec(o.owner, 'hr.payroll.line.inputs.set', {
      lineId: octLineA.id,
      inputs: {
        ...octLineA.inputs,
        allowances: [
          { label: 'Phụ cấp ăn trưa', type: 'meal_cash', amount: '730000', namedInContract: false },
        ],
        overtime: [{ dayKind: 'normal_day', night: false, hours: '8' }],
        bonus: '3000000',
        advance: '500000',
        expenseReimbursement: '1200000',
      },
    });
    const octSheetAfter = await o.query<HrRunSheet>(o.owner, 'hr.payroll.run.sheet', {
      runId: runOct.runId,
    });
    const octLineAAfter = octSheetAfter.lines.find((l) => l.employeeId === empA.employeeId)!;
    expect(octLineAAfter.status).toBe('calculated');
    await o.exec(
      o.owner,
      'hr.payroll.run.approve',
      { runId: runOct.runId, fingerprint: octSheetAfter.fingerprint, acceptFlags: true },
      asMfa(o.owner),
    );
    await o.exec(o.owner, 'hr.payslip.publish', { runId: runOct.runId });

    // Open a DRAFT 2026-11 run (must be excluded from self hub!)
    await o.exec<HrRunWritten>(o.owner, 'hr.payroll.run.open', { month: '2026-11' });

    // Staff A disputes 2026-09 receipt (leaves 2026-10 unconfirmed -> 1 unconfirmed, 1 disputed)
    const receiptsA = await o.query<Array<{ id: string; month: string }>>(
      o.staffA,
      'hr.self.payslip_receipt.list',
      {},
    );
    const sepReceiptA = receiptsA.find((r) => r.month === '2026-09')!;
    await o.exec(o.staffA, 'hr.self.payslip.dispute', {
      receiptId: sepReceiptA.id,
      reason: 'Cần đối chiếu ngày công kỳ tháng 9',
    });

    // PIT finalization items for 2026: Staff A authorized with 03/TNCN issued, Staff B with different ref
    await o.exec(o.owner, 'hr.declarations.pit_finalization.sync', { taxYear: 2026 });
    const pitList = await o.query<HrPitFinalizationListResult>(
      o.owner,
      'hr.declarations.pit_finalization.list',
      { taxYear: 2026 },
    );
    const pitA = pitList.items.find((i) => i.employeeId === empA.employeeId)!;
    const pitB = pitList.items.find((i) => i.employeeId === empB.employeeId)!;
    await o.exec(o.staffA, 'hr.self.pit_authorization.submit', {
      taxYear: 2026,
      singleIncomeAttested: true,
    });
    await o.exec(o.owner, 'hr.declarations.pit_finalization.update', {
      itemId: pitA.id,
      eligibilityStatus: 'eligible',
      authorizationStatus: 'pending_sign',
      certificate03Issued: true,
      certificate03Ref: CERT_REF_A,
    });
    await o.exec(o.owner, 'hr.declarations.pit_finalization.update', {
      itemId: pitB.id,
      certificate03Issued: true,
      certificate03Ref: CERT_REF_B,
    });

    // Onboarding submission, mandatory documents, profile change, letter request, and pending policy for Staff A
    await o.exec(o.staffA, 'hr.self.onboarding.submit', {
      contactConfirmed: true,
      idConfirmed: true,
      bankConfirmed: true,
      handbookConfirmed: false,
    });
    await o.exec(o.owner, 'hr.employee_document.upsert', {
      employeeId: empA.employeeId!,
      documentKind: 'cccd_id',
      title: 'CCCD mặt trước/sau',
      issuedOn: '2025-01-10',
    });
    await o.exec(o.staffA, 'hr.self.profile_change.submit', {
      requestKind: 'contact',
      phone: '0909123456',
      reason: 'Đổi số điện thoại cá nhân',
    });
    await o.exec(o.staffA, 'hr.self.employment_letter.submit', {
      letterKind: 'employment_verification',
      includeSalary: false,
      purpose: 'Bổ sung hồ sơ ngân hàng',
    });
    await o.exec(o.owner, 'hr.policy.publish', {
      policyTitle: 'Nội quy lao động 2026',
      policyVersion: 'v2026.1',
    });

    // 3. Query hr.self.hub.read as Staff A
    const hubA = await o.query<HrSelfHubReadResult>(o.staffA, 'hr.self.hub.read', {
      taxYear: 2026,
    });
    expect(hubA.linked).toBe(true);
    expect(hubA.taxYear).toBe(2026);
    expect(hubA.payslipVariance).not.toBeNull();
    expect(hubA.pitSummary).not.toBeNull();
    expect(hubA.onboardingProfile).not.toBeNull();

    // Verify ZERO raw sealed PII appears anywhere in serialized hubA
    const serializedA = JSON.stringify(hubA);
    expect(serializedA).not.toContain(RAW_CCCD_A);
    expect(serializedA).not.toContain(RAW_TAX_A);
    expect(serializedA).not.toContain(RAW_BHXH_A);
    expect(serializedA).not.toContain(RAW_BANK_A);
    // Cross-employee isolation: Staff A never sees Staff B's cert ref or employee/line IDs
    expect(serializedA).not.toContain(CERT_REF_B);
    expect(serializedA).not.toContain(empB.employeeId!);

    // Verify draft 2026-11 run excluded; latest 2 approved are 2026-10 vs 2026-09
    const pvA = hubA.payslipVariance!;
    expect(pvA.hasComparison).toBe(true);
    expect(pvA.current?.month).toBe('2026-10');
    expect(pvA.previous?.month).toBe('2026-09');
    expect(pvA.direction).toBe('up');
    expect(pvA.unconfirmedCount).toBe(1);
    expect(pvA.disputedCount).toBe(1);

    // Exact decimal.js deltas
    const expectedNetDelta = toMoney(
      money(octLineAAfter.figures!.net).minus(money(sepLineA.figures!.net)),
    );
    const expectedGrossDelta = toMoney(
      money(octLineAAfter.figures!.gross).minus(money(sepLineA.figures!.gross)),
    );
    expect(pvA.deltas?.net).toBe(expectedNetDelta);
    expect(pvA.deltas?.gross).toBe(expectedGrossDelta);
    expect(pvA.deltas?.allowances).toBe('730000');
    expect(pvA.deltas?.bonusAndRetro).toBe('3000000');
    expect(pvA.deltas?.deductions).toBe('500000');
    expect(pvA.deltas?.expenseReimbursement).toBe('1200000');
    expect(money(pvA.deltas!.overtimeAndNight).greaterThan(0)).toBe(true);
    expect(pvA.drivers).toEqual(
      expect.arrayContaining([
        'overtime_changed',
        'bonus_retro_changed',
        'allowance_changed',
        'deduction_changed',
        'reimbursement_changed',
      ]),
    );
    expect(pvA.netChangePct).not.toBeNull();
    expect(pvA.grossChangePct).not.toBeNull();

    // Exact YTD 03/TNCN summary across 2026 approved runs (Sep + Oct; draft Nov excluded)
    const pitSummaryA = hubA.pitSummary!;
    expect(pitSummaryA.taxYear).toBe(2026);
    expect(pitSummaryA.approvedMonthsCount).toBe(2);
    expect(pitSummaryA.grossYtd).toBe(
      toMoney(money(sepLineA.figures!.gross).plus(money(octLineAAfter.figures!.gross))),
    );
    expect(pitSummaryA.pitWithheldYtd).toBe(
      toMoney(money(sepLineA.figures!.pit).plus(money(octLineAAfter.figures!.pit))),
    );
    expect(pitSummaryA.netYtd).toBe(
      toMoney(money(sepLineA.figures!.net).plus(money(octLineAAfter.figures!.net))),
    );
    expect(pitSummaryA.eligibilityStatus).toBe('eligible');
    expect(pitSummaryA.authorizationStatus).toBe('pending_sign');
    expect(pitSummaryA.singleIncomeAttested).toBe(true);
    expect(pitSummaryA.continuous12m).toBe(true);
    expect(pitSummaryA.certificate03Issued).toBe(true);
    expect(pitSummaryA.certificate03Ref).toBe(CERT_REF_A);
    expect(pitSummaryA.notSentNotice).toBe(DECLARATION_NOT_SENT);

    // Presence-only onboarding/profile readiness
    const opA = hubA.onboardingProfile!;
    expect(opA.hasNationalId).toBe(true);
    expect(opA.hasTaxCode).toBe(true);
    expect(opA.hasInsuranceNumber).toBe(true);
    expect(opA.hasBankAccount).toBe(true);
    expect(opA.latestOnboarding).toMatchObject({
      status: 'pending',
      contactConfirmed: true,
      idConfirmed: true,
      bankConfirmed: true,
      handbookConfirmed: false,
    });
    expect(opA.mandatoryDocuments.totalRequired).toBe(4);
    expect(opA.mandatoryDocuments.verifiedCount).toBe(1);
    expect(opA.mandatoryDocuments.missingKinds).toEqual(
      expect.arrayContaining(['degree_certificate', 'health_check', 'tax_commitment_08']),
    );
    expect(opA.pendingProfileChangeCount).toBe(1);
    expect(opA.latestProfileChangeStatus).toBe('pending');
    expect(opA.pendingLetterRequestCount).toBe(1);
    expect(opA.latestLetterRequestStatus).toBe('pending');
    expect(opA.pendingPolicyCount).toBe(1);

    expect(hubA.readiness.scorePct).toBeGreaterThan(0);
    expect(hubA.readiness.scorePct).toBeLessThan(100);
    expect(hubA.readiness.pendingActionCount).toBeGreaterThan(0);
    expect(hubA.readiness.actionItems.map((i) => i.kind)).toEqual(
      expect.arrayContaining([
        'disputed_payslips',
        'unconfirmed_payslips',
        'pit_authorization_pending',
        'mandatory_documents_missing',
        'onboarding_incomplete',
        'pending_policies',
        'pending_profile_changes',
        'pending_letters',
      ]),
    );
    expect(hubA.readiness.actionItems[0]).toMatchObject({
      kind: 'disputed_payslips',
      severity: 'high',
      targetTab: 'pay',
      targetAnchor: '#hr-my-payslips',
    });

    // Verify strictly ZERO ctx.openMany unsealing by calling handler directly with throwing openMany
    const adminDb = createDb(adminPool);
    await adminDb.transaction().execute(async (trx) => {
      await sql`SELECT ludy_kernel.ctx_write(jsonb_build_object(
        'v', 1, 'org', ${o.orgId}::uuid, 'actor', 'user', 'user', ${o.staffA}::uuid,
        'role', 'member', 'le_scope', jsonb_build_array('*'), 'flags', '[]'::jsonb
      ))`.execute(trx);
      await sql`SET LOCAL ROLE ludy_tenant`.execute(trx);
      const directRes = await selfHubRead.handler(
        {
          trx,
          orgId: o.orgId,
          actor: asUser(o.staffA),
          role: 'member',
          openMany: async () => {
            throw new Error('openMany MUST NOT be called in hr.self.hub.read');
          },
          query: async () => ({ status: 'not_installed' as const, module: 'hr' }),
          reviserOf: () => null,
          agent: null,
          memberVy: null,
          installed: () => true,
        } as unknown as Parameters<typeof selfHubRead.handler>[0],
        { taxYear: 2026 },
      );
      expect(directRes.linked).toBe(true);
      expect(directRes.onboardingProfile?.hasNationalId).toBe(true);
    });

    // 4. Cross-employee isolation for Staff B (flat net_unchanged variance, only own cert ref)
    const hubB = await o.query<HrSelfHubReadResult>(o.staffB, 'hr.self.hub.read', {
      taxYear: 2026,
    });
    expect(hubB.linked).toBe(true);
    expect(hubB.payslipVariance?.hasComparison).toBe(true);
    expect(hubB.payslipVariance?.direction).toBe('flat');
    expect(hubB.payslipVariance?.drivers).toEqual(['net_unchanged']);
    expect(hubB.payslipVariance?.deltas?.net).toBe('0');
    expect(hubB.pitSummary?.certificate03Ref).toBe(CERT_REF_B);
    expect(JSON.stringify(hubB)).not.toContain(CERT_REF_A);
    expect(JSON.stringify(hubB)).not.toContain(empA.employeeId!);
    expect(hubB.onboardingProfile?.hasNationalId).toBe(false);
    expect(hubB.onboardingProfile?.hasBankAccount).toBe(false);

    // 5. Cross-org isolation: otherOrg sees nothing from o.orgId
    const otherHub = await otherOrg.query<HrSelfHubReadResult>(otherOrg.staffA, 'hr.self.hub.read', {
      taxYear: 2026,
    });
    expect(otherHub.linked).toBe(false);

    // 6. Zero-PII & zero-VND metered Ly explainer orchestration
    const portsA: HrSelfHubAiPorts = {
      readHub: (inp) => o.query<HrSelfHubReadResult>(o.staffA, 'hr.self.hub.read', inp),
      recordAudit: (inp) => o.exec(o.staffA, 'hr.self.hub.ai_audit', inp),
      readAiStatus: () => o.query<HrSelfHubAiStatusResult>(o.staffA, 'hr.self.hub.ai_status', {}),
    };

    // Unlinked explainer returns cleanly without AI
    const portsUnlinked: HrSelfHubAiPorts = {
      readHub: (inp) => o.query<HrSelfHubReadResult>(o.unlinked, 'hr.self.hub.read', inp),
      recordAudit: (inp) => o.exec(o.unlinked, 'hr.self.hub.ai_audit', inp),
      readAiStatus: () => o.query<HrSelfHubAiStatusResult>(o.unlinked, 'hr.self.hub.ai_status', {}),
    };
    const unlinkedExplain = await runHrSelfPayslipVarianceExplainWithLy(
      hrSelfHubAi(null, new DraftBudget({ perUserPerMinute: 20 })),
      portsUnlinked,
      rt,
      o.orgId,
      asUser(o.unlinked),
      { taxYear: 2026, lang: 'vi', withAi: true },
    );
    expect(unlinkedExplain.linked).toBe(false);
    expect(unlinkedExplain.ai).toBe('off');

    // Deterministic AI-off mode
    const offExplain: HrSelfPayslipVarianceExplainResult =
      await runHrSelfPayslipVarianceExplainWithLy(
        hrSelfHubAi(null, new DraftBudget({ perUserPerMinute: 20 })),
        portsA,
        rt,
        o.orgId,
        asUser(o.staffA),
        { taxYear: 2026, lang: 'vi', withAi: false },
      );
    expect(offExplain.ai).toBe('off');
    expect(offExplain.linked).toBe(true);
    expect(offExplain.hasComparison).toBe(true);
    expect(offExplain.summary).toContain('2026-10');
    expect(offExplain.summary).not.toContain('Nguyễn Văn An');
    expect(offExplain.summary).not.toContain(CERT_REF_A);
    expect(offExplain.summary).not.toContain(RAW_CCCD_A);

    // Live mocked Ly: verify prompt payload has ZERO PII, ZERO cert ref, ZERO raw VND amounts
    let seenPromptPayload = '';
    const liveExplain = await runHrSelfPayslipVarianceExplainWithLy(
      hrSelfHubAi(
        {
          hrSelfPayslipVarianceExplain: async (promptInput, opts) => {
            seenPromptPayload = JSON.stringify(promptInput);
            return explainSelfPayslipVarianceWithLy(promptInput, {
              ...opts,
              aiEnabled: true,
              generate: async () =>
                metered('hr.self_payslip_variance_explain', async () => ({
                  output: {
                    summary: `So sánh kỳ ${promptInput.source.currentMonth} với ${promptInput.source.previousMonth}: thực lĩnh tăng ${promptInput.source.netChangePct}% nhờ làm thêm giờ và thưởng.`,
                    highlights: [
                      `Có ${promptInput.source.unconfirmedPayslipCount} phiếu lương chờ xác nhận và ${promptInput.source.disputedPayslipCount} phiếu đang phản hồi.`,
                    ],
                    nextActions: [
                      'Kiểm tra chi tiết từng khoản trên phiếu lương gốc và tự bấm xác nhận.',
                    ],
                  },
                  usage: { inputTokens: 80, outputTokens: 32 },
                })),
            });
          },
        },
        new DraftBudget({ perUserPerMinute: 20 }),
      ),
      portsA,
      rt,
      o.orgId,
      asUser(o.staffA),
      { taxYear: 2026, lang: 'vi', withAi: true },
    );
    expect(liveExplain.ai).toBe('used');
    expect(seenPromptPayload).toContain('"alias":"E1"');
    expect(seenPromptPayload).toContain('2026-10');
    expect(seenPromptPayload).not.toContain('Nguyễn Văn An');
    expect(seenPromptPayload).not.toContain(empA.employeeId!);
    expect(seenPromptPayload).not.toContain(RAW_CCCD_A);
    expect(seenPromptPayload).not.toContain(RAW_TAX_A);
    expect(seenPromptPayload).not.toContain(RAW_BHXH_A);
    expect(seenPromptPayload).not.toContain(RAW_BANK_A);
    expect(seenPromptPayload).not.toContain(CERT_REF_A);
    expect(seenPromptPayload).not.toContain('20000000');
    expect(seenPromptPayload).not.toContain('3000000');

    // Malicious model attempting to leak raw VND or cert ref -> refused & deterministic fallback
    const leakRefused = await runHrSelfPayslipVarianceExplainWithLy(
      hrSelfHubAi(
        {
          hrSelfPayslipVarianceExplain: async (promptInput, opts) =>
            explainSelfPayslipVarianceWithLy(promptInput, {
              ...opts,
              aiEnabled: true,
              generate: async () => ({
                output: {
                  summary: `Lương kỳ 2026-10 của bạn tăng thêm 3.000.000 VND, chứng từ ${CERT_REF_A}.`,
                  highlights: [],
                  nextActions: [],
                },
                usage: { inputTokens: 60, outputTokens: 20 },
              }),
            }),
        },
        new DraftBudget({ perUserPerMinute: 20 }),
      ),
      portsA,
      rt,
      o.orgId,
      asUser(o.staffA),
      { taxYear: 2026, lang: 'vi', withAi: true },
    );
    expect(leakRefused.ai).toBe('error');
    expect(leakRefused.summary).toBe(leakRefused.deterministicSummary);
    expect(leakRefused.summary).not.toContain(CERT_REF_A);

    // Budget exhaustion -> over_budget deterministic fallback
    const budgetExhausted = await runHrSelfPayslipVarianceExplainWithLy(
      hrSelfHubAi(
        {
          hrSelfPayslipVarianceExplain: async () => {
            throw new AiBudgetExhaustedError('module', '50000');
          },
        },
        new DraftBudget({ perUserPerMinute: 20 }),
      ),
      portsA,
      rt,
      o.orgId,
      asUser(o.staffA),
      { taxYear: 2026, lang: 'vi', withAi: true },
    );
    expect(budgetExhausted.ai).toBe('over_budget');
    expect(budgetExhausted.summary).toBe(budgetExhausted.deterministicSummary);

    // Kill-switch active stops AI and falls back deterministically
    await adminPool.query(
      `INSERT INTO ludy_kernel.kill_switch (org_id, scope, target, reason, engaged_by)
       VALUES ($1, 'module', 'hr', 'Stage 28B test kill switch', $2)`,
      [o.orgId, o.owner],
    );
    const stoppedStatus = await o.query<HrSelfHubAiStatusResult>(
      o.staffA,
      'hr.self.hub.ai_status',
      {},
    );
    expect(stoppedStatus.aiStopped).toBe(true);

    const killedExplain = await runHrSelfPayslipVarianceExplainWithLy(
      hrSelfHubAi(
        {
          hrSelfPayslipVarianceExplain: async () => {
            throw new Error('Model must not be called when kill switch is engaged');
          },
        },
        new DraftBudget({ perUserPerMinute: 20 }),
      ),
      portsA,
      rt,
      o.orgId,
      asUser(o.staffA),
      { taxYear: 2026, lang: 'vi', withAi: true },
    );
    expect(killedExplain.ai).toBe('off');
    expect(killedExplain.summary).toBe(killedExplain.deterministicSummary);

    // Release kill switch before subsequent HR write commands
    await adminPool.query(
      `UPDATE ludy_kernel.kill_switch
          SET released_at = now(), released_by = $2
        WHERE org_id = $1 AND released_at IS NULL`,
      [o.orgId, o.owner],
    );

    // Zero-PII audit event assertion
    const auditRows = (
      await adminPool.query<{ detail: Record<string, unknown> }>(
        `SELECT detail
           FROM ludy_kernel.audit_event
          WHERE org_id = $1
            AND command = 'hr.self.hub.ai_audit'
            AND outcome = 'ok'
          ORDER BY id DESC`,
        [o.orgId],
      )
    ).rows;
    expect(auditRows.length).toBeGreaterThanOrEqual(4);
    for (const row of auditRows) {
      expect(row.detail).toMatchObject({
        taxYear: 2026,
        hasComparison: true,
      });
      expect(typeof row.detail.driverCount).toBe('number');
      const dStr = JSON.stringify(row.detail);
      expect(dStr).not.toContain('Nguyễn Văn An');
      expect(dStr).not.toContain(empA.employeeId!);
      expect(dStr).not.toContain(RAW_CCCD_A);
      expect(dStr).not.toContain(CERT_REF_A);
      expect(dStr).not.toContain('20000000');
    }

    // 7. PDPL erasure exclusion: once employee is erased, hr.self.hub.read returns linked=false
    await o.exec(o.owner, 'hr.payroll.employee.end', {
      employeeId: empB.employeeId!,
      endedOn: '2026-12-01',
    });
    await adminPool.query(
      `UPDATE ludy_hr.payroll_employee
          SET ended_on = ((now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date - interval '10 years 2 days')::date
        WHERE org_id = $1 AND id = $2`,
      [o.orgId, empB.employeeId!],
    );
    await o.exec(
      o.owner,
      'hr.payroll.employee.erase',
      { employeeId: empB.employeeId! },
      asMfa(o.owner),
    );
    const erasedHub = await o.query<HrSelfHubReadResult>(o.staffB, 'hr.self.hub.read', {
      taxYear: 2026,
    });
    expect(erasedHub.linked).toBe(false);
    expect(erasedHub.payslipVariance).toBeNull();
    expect(erasedHub.pitSummary).toBeNull();
    expect(erasedHub.onboardingProfile).toBeNull();
  }, 60_000);
});
