// SPDX-License-Identifier: AGPL-3.0-only
// Stage 42 S42-1 PostgreSQL 17 DB integration tests (#12350):
// 1. VN 3-step guided payroll state (`hr.payroll.guided.state`), Stage 41 onboarding payroll blockers
//    with zero `ctx.openMany` unsealing, MoM variance outliers, and 4 deterministic `llmCost: 0` checks.
// 2. Global Mode (`global`, `USD`) guided payroll state & batch sync: zero VN BHXH blocker leak,
//    `showVietQr: false`, `globalDeductionRulesCount > 0`, and VN-only sync sources marked `skipped`.
// 3. Idempotent `hr.payroll.guided.sync_all`: `openIfMissing: true`, repeated call no-op with identical
//    fingerprint, manual override preservation, and `409 HR_RUN_NOT_DRAFT` on approved runs.
// 4. Idempotent 3-channel `hr.payroll.guided.publish_payslips`: `409 HR_RUN_NOT_APPROVED` on draft,
//    unified receipt/email/chat publish on approved run, and zero duplicate rows on repeated calls.
// 5. RBAC (`member`/`viewer` 403), narrow `le_scope` isolation (403), and zero salary/PII/fingerprint
//    persistence in WORM `ludy_kernel.audit_event`.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { sql } from 'kysely';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type {
  HrPayrollGuidedAiStatusResult,
  HrPayrollGuidedBriefResult,
  HrPayrollGuidedPublishPayslipsResult,
  HrPayrollGuidedStateResult,
  HrPayrollGuidedSyncAllResult,
  HrRunSheet,
  HrRunWritten,
  HrWritten,
} from '@ludy/kernel-contract';
import {
  CredentialVault,
  Runtime,
  SUBJECT_WRAP_INFO,
  SubjectVault,
  parseVaultKey,
  type UserActor,
} from '@ludy/kernel-runtime';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import {
  hrCommands,
  hrQueries,
  payrollGuidedPublishPayslips,
  payrollGuidedState,
  payrollGuidedSyncAll,
} from '@ludy/mod-hr';
import { createSessionStatusSource } from '../src/sessions.ts';
import { createTestDatabase, dropTestDatabase } from './fixtures/test-db.ts';
import { TEST_MANIFESTS } from './manifests.ts';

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

const RAW_CCCD_VN = '079095000001';
const RAW_TAX_VN = '8012344201';
const RAW_BHXH_VN = '7920124201';
const RAW_BANK_VN = '19038888420101';
const RAW_CCCD_GLOBAL = 'US9900420001';
const RAW_TAX_GLOBAL = '8099420001';
const RAW_BANK_GLOBAL = 'US89370400440532014201';

suite('HR Stage 42 S42-1 3-Step Guided Payroll Run Contract, Readiness, Sync & Publish (#12350)', () => {
  const dbName = `ludy_test_hr42s1_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let appUrl = '';
  let adminPool: pg.Pool;
  let appPool: pg.Pool;
  let rt: Runtime;

  const root = parseVaultKey(randomBytes(32).toString('base64'));
  const subjectVault = new SubjectVault(
    new CredentialVault([root]).deriveKeys(SUBJECT_WRAP_INFO),
  );

  const asUser = (userId: string): UserActor => ({
    type: 'user',
    userId,
    aal: 'aal1',
    sessionId: randomUUID(),
  });

  const asMfa = (userId: string): UserActor => ({
    type: 'user',
    userId,
    aal: 'aal2',
    mfaAt: Math.floor(Date.now() / 1000),
    sessionId: randomUUID(),
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  beforeAll(async () => {
    await createTestDatabase(ADMIN as string, dbName);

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
      commands: [...kernelCommands, ...hrCommands, ...financeCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...hrQueries, ...financeQueries],
    });
  }, 120_000);

  afterAll(async () => {
    await Promise.all([adminPool?.end(), appPool?.end()]);
    if (!ADMIN) return;
    await dropTestDatabase(ADMIN, dbName);
  });

  async function setupOrg(
    prefix: string,
    locale?: { countryCode: string; localizationPack: 'vn' | 'global'; baseCurrency: string },
  ) {
    const tag = `${prefix}-${randomUUID().slice(0, 8)}`;
    const db = createDb(appPool);
    const person = (role: string, name: string) =>
      upsertIdentity(db, {
        issuer: 'hr42s1',
        subject: `${role}-${tag}`,
        email: `${role}-${tag}@hr42s1.test`,
        name,
      });

    const owner = await person('owner', `Owner S42 ${tag}`);
    const admin = await person('admin', `Admin S42 ${tag}`);
    const staffEmail = await person('staff1', `Nguyen Van An S42 ${tag}`);
    const member = await person('member', `Member S42 ${tag}`);
    const viewer = await person('viewer', `Viewer S42 ${tag}`);

    const { orgId } = await createOrg(rt, asMfa(owner), `Org S42 ${tag}`, undefined, undefined, locale);
    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'admin'),
              ($1, $3, 'member'),
              ($1, $4, 'member'),
              ($1, $5, 'viewer')`,
      [orgId, admin, staffEmail, member, viewer],
    );

    const legalEntityId = (
      await adminPool.query<{ id: string }>(
        `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 ORDER BY is_default DESC, id ASC LIMIT 1`,
        [orgId],
      )
    ).rows[0]!.id;

    const exec = <O>(
      userId: string,
      name: string,
      input: unknown = {},
      actor: UserActor = asMfa(userId),
    ) => rt.execute<O>(name, input, { actor, orgId, idempotencyKey: randomUUID() });

    const query = <O>(
      userId: string,
      name: string,
      input: unknown = {},
      actor: UserActor = asMfa(userId),
    ) => rt.query<O>(name, input, { actor, orgId });

    return {
      tag,
      orgId,
      legalEntityId,
      owner,
      admin,
      staffEmail,
      member,
      viewer,
      exec,
      query,
    };
  }

  it('orchestrates VN 3-step guided payroll state, onboarding blockers without unsealing, idempotent sync_all + manual override preservation, and idempotent 3-channel publish_payslips', async () => {
    const o = await setupOrg('vn-full');

    // Employee 1: Complete VN profile, linked user with email + Telegram opt-in.
    const empComplete = await o.exec<HrWritten>(o.owner, 'hr.payroll.employee.add', {
      legalEntityId: o.legalEntityId,
      displayName: 'Tran Thi Complete S42',
      userId: o.staffEmail,
      birthDate: '1995-05-12',
      phone: '0909123456',
      address: '123 Le Loi, Q1, HCMC',
      emergencyContact: 'Tran Van Cha - 0900000111',
      identityNumber: RAW_CCCD_VN,
      taxCode: RAW_TAX_VN,
      insuranceNumber: RAW_BHXH_VN,
      bankCode: 'VCB',
      accountNumber: RAW_BANK_VN,
      employment: {
        effectiveFrom: '2026-01-01',
        contractType: 'indefinite',
        baseWage: '18000000',
        region: 'I',
      },
    });

    // Employee 2: Incomplete VN profile (missing CCCD, taxCode, insuranceNumber, bankPayout) and no linked user (no email).
    const empIncomplete = await o.exec<HrWritten>(o.owner, 'hr.payroll.employee.add', {
      legalEntityId: o.legalEntityId,
      displayName: 'Le Van Missing S42',
      employment: {
        effectiveFrom: '2026-01-01',
        contractType: 'indefinite',
        baseWage: '15000000',
        region: 'I',
      },
    });

    // Open & approve baseline month 2026-08 so 2026-09 produces real MoM variance.
    const augRun = await o.exec<HrRunWritten>(o.owner, 'hr.payroll.run.open', {
      month: '2026-08',
      legalEntityId: o.legalEntityId,
    });
    const augSheet = await o.query<HrRunSheet>(o.owner, 'hr.payroll.run.sheet', {
      runId: augRun.runId,
    });
    await o.exec<HrRunWritten>(o.owner, 'hr.payroll.run.approve', {
      runId: augRun.runId,
      fingerprint: augSheet.fingerprint,
      acceptFlags: true,
    });

    // Give empComplete a +40% raise effective 2026-09-01 to trigger guided_variance_outlier (>20%).
    await o.exec(o.owner, 'hr.payroll.employment.add', {
      employeeId: empComplete.employeeId,
      effectiveFrom: '2026-09-01',
      contractType: 'indefinite',
      baseWage: '25200000',
      region: 'I',
    });

    // Seed an approved overtime request (with required `month`) and an approved unlinked staff expense
    // claim (`settlement_mode = 'payroll_reimbursement'`) in 2026-09 so state counts and sync_all cover both.
    await adminPool.query(
      `INSERT INTO ludy_hr.overtime_request
         (org_id, legal_entity_id, employee_id, month, work_date, day_type, is_night, hours, status, created_by)
       VALUES ($1, $2, $3, '2026-09', '2026-09-10', 'weekday', false, 4, 'approved', $4)`,
      [o.orgId, o.legalEntityId, empComplete.employeeId, o.owner],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.staff_expense_claim
         (org_id, legal_entity_id, employee_id, category, expense_on, amount, status, settlement_mode, settlement_month, settled_at, created_by)
       VALUES ($1, $2, $3, 'transport_grab', '2026-09-12', '250000', 'approved', 'payroll_reimbursement', '2026-09', now(), $4)`,
      [o.orgId, o.legalEntityId, empComplete.employeeId, o.owner],
    );

    // 1. Missing run state for 2026-09: ZERO SubjectVault unsealing!
    const openSpy = vi.spyOn(subjectVault, 'open');
    const unwrapSpy = vi.spyOn(subjectVault, 'unwrap');

    const missingState = await o.query<HrPayrollGuidedStateResult>(
      o.admin,
      'hr.payroll.guided.state',
      { month: '2026-09', legalEntityId: o.legalEntityId },
    );
    expect(openSpy).not.toHaveBeenCalled();
    expect(unwrapSpy).not.toHaveBeenCalled();
    expect(missingState.recommendedStep).toBe(1);
    expect(missingState.inputs.run.status).toBe('missing');
    expect(missingState.inputs.run.runId).toBeNull();
    expect(missingState.inputs.run.localizationPack).toBe('vn');
    expect(missingState.inputs.run.currency).toBe('VND');
    expect(missingState.inputs.sources.overtimeApproved).toBe(1);
    expect(missingState.inputs.sources.stage6bPendingSync).toBe(1);
    expect(missingState.finalize.payout.showVietQr).toBe(true);

    // Stage 41 onboarding payroll blockers: empComplete has 0 missing, empIncomplete has all 4 VN blockers.
    expect(missingState.inputs.onboardingBlockersTotal).toBe(1);
    expect(missingState.inputs.onboardingBlockers[0]).toMatchObject({
      employeeId: empIncomplete.employeeId,
      displayName: 'Le Van Missing S42',
    });
    expect(missingState.inputs.onboardingBlockers[0]!.payrollBlockingMissing).toEqual(
      expect.arrayContaining(['nationalId', 'bankPayout', 'taxCode', 'insuranceNumber']),
    );

    // 2. Idempotent batch sync with openIfMissing: true opens draft run and syncs approved OT.
    const sync1 = await o.exec<HrPayrollGuidedSyncAllResult>(
      o.owner,
      'hr.payroll.guided.sync_all',
      { month: '2026-09', legalEntityId: o.legalEntityId, openIfMissing: true },
    );
    expect(sync1.openedRun).toBe(true);
    expect(sync1.month).toBe('2026-09');
    expect(sync1.fingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(sync1.sources.map((s) => s.source)).toEqual([
      'leave',
      'overtime',
      'stage6b',
      'stage8c',
      'attendance_pay',
      'commission',
      'recalculate',
    ]);

    // Second sync_all call is a clean idempotent no-op with identical fingerprint.
    const sync2 = await o.exec<HrPayrollGuidedSyncAllResult>(
      o.owner,
      'hr.payroll.guided.sync_all',
      { runId: sync1.runId },
    );
    expect(sync2.openedRun).toBe(false);
    expect(sync2.totalUpdatedLines).toBe(0);
    expect(sync2.fingerprint).toBe(sync1.fingerprint);

    // 3. Manual override preservation: edit empComplete's overtime manually, then re-run sync_all.
    const draftState = await o.query<HrPayrollGuidedStateResult>(
      o.admin,
      'hr.payroll.guided.state',
      { runId: sync1.runId },
    );
    expect(openSpy).not.toHaveBeenCalled();
    expect(unwrapSpy).not.toHaveBeenCalled();
    expect(draftState.variance.hasRun).toBe(true);
    expect(draftState.variance.baselineMonth).toBe('2026-08');
    expect(draftState.variance.checks).toHaveLength(4);
    expect(draftState.variance.checks.every((c) => c.llmCost === 0)).toBe(true);

    const varianceCheck = draftState.variance.checks.find(
      (c) => c.code === 'guided_variance_outlier',
    )!;
    expect(varianceCheck.count).toBeGreaterThanOrEqual(1);
    expect(varianceCheck.severity).toBe('warn');
    expect(varianceCheck.aliases.every((a) => /^E\d+$/.test(a))).toBe(true);

    const emp1Row = draftState.variance.rows.find((r) => r.employeeId === empComplete.employeeId)!;
    expect(emp1Row.lineId).toBeTruthy();
    expect(emp1Row.editable).toBe(true);
    expect(emp1Row.reasons).toContain('net_jump_over_20pct');

    // Set a manual overtime override (7 hours instead of approved 4 hours, valid dayKind 'normal_day').
    await o.exec(o.owner, 'hr.payroll.line.inputs.set', {
      lineId: emp1Row.lineId,
      inputs: {
        overtime: [{ dayKind: 'normal_day', night: false, hours: '7' }],
      },
    });
    const sheetAfterManual = await o.query<HrRunSheet>(o.owner, 'hr.payroll.run.sheet', {
      runId: sync1.runId,
    });
    const syncAfterManual = await o.exec<HrPayrollGuidedSyncAllResult>(
      o.owner,
      'hr.payroll.guided.sync_all',
      { runId: sync1.runId },
    );
    const otSource = syncAfterManual.sources.find((s) => s.source === 'overtime')!;
    expect(otSource.skippedManualOverrides).toBe(1);
    expect(otSource.status).toBe('skipped');
    expect(otSource.messageCode).toBe('MANUAL_OVERRIDE_PRESERVED');
    expect(syncAfterManual.fingerprint).toBe(sheetAfterManual.fingerprint);

    const sheetVerified = await o.query<HrRunSheet>(o.owner, 'hr.payroll.run.sheet', {
      runId: sync1.runId,
    });
    const manualLine = sheetVerified.lines.find((l) => l.employeeId === empComplete.employeeId)!;
    const overtimeEntries = manualLine.inputs.overtime as Array<{ hours: string }>;
    expect(overtimeEntries[0]?.hours).toBe('7');

    // 4. Draft run rejects publish_payslips with 409 HR_RUN_NOT_APPROVED.
    await expect(
      o.exec(o.owner, 'hr.payroll.guided.publish_payslips', { runId: sync1.runId }),
    ).rejects.toMatchObject({ code: 'HR_RUN_NOT_APPROVED', status: 409 });

    // 5. Approve run via pure MFA-gated R3 command, then confirm sync_all rejects frozen run (409).
    await o.exec<HrRunWritten>(o.owner, 'hr.payroll.run.approve', {
      runId: sync1.runId,
      fingerprint: syncAfterManual.fingerprint,
      acceptFlags: true,
    });

    await expect(
      o.exec(o.owner, 'hr.payroll.guided.sync_all', { runId: sync1.runId }),
    ).rejects.toMatchObject({ code: 'HR_RUN_NOT_DRAFT', status: 409 });

    // Confirm pure approve did not publish receipts/emails/chat on its own.
    const approvedStateBeforePublish = await o.query<HrPayrollGuidedStateResult>(
      o.admin,
      'hr.payroll.guided.state',
      { runId: sync1.runId },
    );
    expect(approvedStateBeforePublish.recommendedStep).toBe(3);
    expect(approvedStateBeforePublish.finalize.payslips.receipts.publishedCount).toBe(0);
    expect(approvedStateBeforePublish.finalize.payslips.email.queued).toBe(0);
    expect(approvedStateBeforePublish.finalize.payslips.chat.notifiedCount).toBe(0);

    // Seed enabled Telegram chat channel + consented member_chat_link for o.staffEmail.
    const chRes = await adminPool.query<{ id: string }>(
      `INSERT INTO ludy_hr.chat_channel (org_id, kind, label, enabled, saved_by)
       VALUES ($1, 'telegram', 'HR Bot S42', true, $2)
       RETURNING id`,
      [o.orgId, o.owner],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.member_chat_link
         (org_id, user_id, channel_id, kind, external_chat_id, consent_given_at)
       VALUES ($1, $2, $3, 'telegram', '999420001', now())`,
      [o.orgId, o.staffEmail, chRes.rows[0]!.id],
    );

    // 6. Default publish_payslips only publishes internal receipts (sendEmails/notifyChat default to false).
    const pubDefault = await o.exec<HrPayrollGuidedPublishPayslipsResult>(
      o.owner,
      'hr.payroll.guided.publish_payslips',
      { runId: sync1.runId },
    );
    expect(pubDefault).toMatchObject({
      runId: sync1.runId,
      month: '2026-09',
      receiptsPublished: 2,
      receiptsAlreadyPublished: 0,
      emailsQueued: 0,
      emailsAlreadySent: 0,
      emailsSkippedNoEmail: 0,
      emailsSkippedInFlight: 0,
      chatQueued: 0,
      chatAlreadyNotified: 0,
      chatOptedIn: 0,
    });

    // Explicit 3-channel publish_payslips: receipts already published, queues 1 email (1 skipped no email), queues 1 chat.
    const pub1 = await o.exec<HrPayrollGuidedPublishPayslipsResult>(
      o.owner,
      'hr.payroll.guided.publish_payslips',
      { runId: sync1.runId, publishReceipts: true, sendEmails: true, notifyChat: true },
    );
    expect(pub1).toMatchObject({
      runId: sync1.runId,
      month: '2026-09',
      receiptsPublished: 0,
      receiptsAlreadyPublished: 2,
      emailsQueued: 1,
      emailsAlreadySent: 0,
      emailsSkippedNoEmail: 1,
      emailsSkippedInFlight: 0,
      chatQueued: 1,
      chatAlreadyNotified: 0,
      chatOptedIn: 1,
    });

    // Immediate second call creates ZERO duplicate rows across all 3 channels (in-flight email is NOT miscounted as already sent).
    const pub2 = await o.exec<HrPayrollGuidedPublishPayslipsResult>(
      o.owner,
      'hr.payroll.guided.publish_payslips',
      { runId: sync1.runId, publishReceipts: true, sendEmails: true, notifyChat: true },
    );
    expect(pub2).toMatchObject({
      runId: sync1.runId,
      month: '2026-09',
      receiptsPublished: 0,
      receiptsAlreadyPublished: 2,
      emailsQueued: 0,
      emailsAlreadySent: 0,
      emailsSkippedNoEmail: 1,
      emailsSkippedInFlight: 1,
      chatQueued: 0,
      chatAlreadyNotified: 1,
      chatOptedIn: 1,
    });

    const [receiptCount, emailQueuedCount, emailTotalCount, chatCount] = await Promise.all([
      adminPool.query<{ n: string }>(
        `SELECT COUNT(*)::text AS n FROM ludy_hr.payslip_receipt WHERE org_id = $1 AND run_id = $2`,
        [o.orgId, sync1.runId],
      ),
      adminPool.query<{ n: string }>(
        `SELECT COUNT(*)::text AS n FROM ludy_hr.payslip_email_delivery WHERE org_id = $1 AND run_id = $2 AND status = 'queued' AND mail_message_id IS NOT NULL`,
        [o.orgId, sync1.runId],
      ),
      adminPool.query<{ n: string }>(
        `SELECT COUNT(*)::text AS n FROM ludy_hr.payslip_email_delivery WHERE org_id = $1 AND run_id = $2`,
        [o.orgId, sync1.runId],
      ),
      adminPool.query<{ n: string }>(
        `SELECT COUNT(*)::text AS n FROM ludy_hr.chat_delivery WHERE org_id = $1 AND kind = 'payslip_published' AND dedupe_key LIKE $2`,
        [o.orgId, `payslip:${sync1.runId}:%`],
      ),
    ]);
    expect(Number(receiptCount.rows[0]!.n)).toBe(2);
    expect(Number(emailQueuedCount.rows[0]!.n)).toBe(1);
    expect(Number(emailTotalCount.rows[0]!.n)).toBe(2);
    expect(Number(chatCount.rows[0]!.n)).toBe(1);

    // 7. Verify AI status & deterministic AI-off brief contracts work cleanly.
    const aiStatus = await o.query<HrPayrollGuidedAiStatusResult>(
      o.admin,
      'hr.payroll.guided.ai_status',
      {},
    );
    expect(typeof aiStatus.aiStopped).toBe('boolean');
    expect(typeof aiStatus.aiBudgetSpent).toBe('boolean');

    const briefEn = await o.query<HrPayrollGuidedBriefResult>(
      o.admin,
      'hr.payroll.guided.brief',
      { runId: sync1.runId, lang: 'en' },
    );
    expect(briefEn.ai.ok).toBe(false);
    expect(briefEn.tainted).toBe(true);
    expect(briefEn.humanApprovalRequired).toBe(true);
    expect(briefEn.checks).toHaveLength(4);
    expect(briefEn.summary).toContain('2026-09');

    // 8. Verify WORM audit_event has ZERO raw salary figures, employee names, emails, bank/ID numbers, or fingerprint.
    const auditRows = await adminPool.query<{ command: string; detail: unknown }>(
      `SELECT command, detail
         FROM ludy_kernel.audit_event
        WHERE org_id = $1
          AND command IN ('hr.payroll.guided.sync_all', 'hr.payroll.guided.publish_payslips')`,
      [o.orgId],
    );
    expect(auditRows.rows.length).toBeGreaterThanOrEqual(4);
    const auditBlob = JSON.stringify(auditRows.rows);
    expect(auditBlob).not.toContain('25200000');
    expect(auditBlob).not.toContain('18000000');
    expect(auditBlob).not.toContain('15000000');
    expect(auditBlob).not.toContain('Tran Thi Complete');
    expect(auditBlob).not.toContain('Le Van Missing');
    expect(auditBlob).not.toContain('@hr42s1.test');
    expect(auditBlob).not.toContain(RAW_CCCD_VN);
    expect(auditBlob).not.toContain(RAW_TAX_VN);
    expect(auditBlob).not.toContain(RAW_BHXH_VN);
    expect(auditBlob).not.toContain(RAW_BANK_VN);
    expect(auditBlob).not.toContain(sync1.fingerprint);
    expect(auditBlob).not.toContain(syncAfterManual.fingerprint);
  }, 60_000);

  it('supports Global Mode (USD) with zero VN BHXH blocker leak, showVietQr=false, and skips VN-only sync sources', async () => {
    const o = await setupOrg('global-usd', {
      countryCode: 'US',
      localizationPack: 'global',
      baseCurrency: 'USD',
    });

    // Global complete employee: has nationalId + taxCode + accountNumber (NO insuranceNumber, NO bankCode).
    await o.exec<HrWritten>(o.owner, 'hr.payroll.employee.add', {
      legalEntityId: o.legalEntityId,
      displayName: 'Alice Global Complete',
      identityNumber: RAW_CCCD_GLOBAL,
      taxCode: RAW_TAX_GLOBAL,
      accountNumber: RAW_BANK_GLOBAL,
      employment: {
        effectiveFrom: '2026-01-01',
        contractType: 'indefinite',
        baseWage: '5000.00',
        region: 'I',
      },
    });

    // Global incomplete employee: missing bank payout only.
    const empMissingBank = await o.exec<HrWritten>(o.owner, 'hr.payroll.employee.add', {
      legalEntityId: o.legalEntityId,
      displayName: 'Bob Global No Bank',
      identityNumber: 'US9900420002',
      taxCode: '8099420002',
      employment: {
        effectiveFrom: '2026-01-01',
        contractType: 'indefinite',
        baseWage: '4000.00',
        region: 'I',
      },
    });

    // Active Global voluntary deduction rule (USD).
    await o.exec(o.owner, 'hr.globalDeduction.rule.upsert', {
      legalEntityId: o.legalEntityId,
      code: 'US_WHT',
      label: 'Federal Withholding',
      kind: 'withholding_tax',
      calcMode: 'pct_of_gross',
      ratePct: '10',
      appliesToAll: true,
    });

    const preState = await o.query<HrPayrollGuidedStateResult>(
      o.admin,
      'hr.payroll.guided.state',
      { month: '2026-09', legalEntityId: o.legalEntityId },
    );
    expect(preState.inputs.run.localizationPack).toBe('global');
    expect(preState.inputs.run.currency).toBe('USD');
    expect(preState.inputs.sources.globalDeductionRulesCount).toBe(1);
    expect(preState.inputs.sources.attendancePayReady).toBe(false);
    expect(preState.inputs.sources.unsyncedCommissions).toBe(0);
    expect(preState.finalize.payout.showVietQr).toBe(false);

    // Zero VN BHXH leak: Alice has 0 blockers; Bob has only ['bankPayout']; check text has zero VN statutory strings.
    expect(preState.inputs.onboardingBlockersTotal).toBe(1);
    expect(preState.inputs.onboardingBlockers[0]).toMatchObject({
      employeeId: empMissingBank.employeeId,
      payrollBlockingMissing: ['bankPayout'],
    });
    expect(preState.inputs.onboardingBlockers[0]!.payrollBlockingMissing).not.toContain(
      'insuranceNumber',
    );
    const globalOnboardingCheck = preState.variance.checks.find(
      (c) => c.code === 'guided_onboarding_payroll_blockers',
    )!;
    expect(globalOnboardingCheck.summaryVi).not.toContain('BHXH');
    expect(globalOnboardingCheck.summaryVi).not.toContain('CCCD');
    expect(globalOnboardingCheck.summaryEn).not.toContain('compulsory social insurance');

    const globalSync = await o.exec<HrPayrollGuidedSyncAllResult>(
      o.owner,
      'hr.payroll.guided.sync_all',
      { month: '2026-09', legalEntityId: o.legalEntityId, openIfMissing: true },
    );
    expect(globalSync.openedRun).toBe(true);
    const attSource = globalSync.sources.find((s) => s.source === 'attendance_pay')!;
    const commSource = globalSync.sources.find((s) => s.source === 'commission')!;
    expect(attSource).toMatchObject({
      status: 'skipped',
      updatedLines: 0,
      messageCode: 'GLOBAL_MODE_VN_ONLY',
    });
    expect(commSource).toMatchObject({
      status: 'skipped',
      updatedLines: 0,
      messageCode: 'GLOBAL_MODE_VN_ONLY',
    });
  }, 60_000);

  it('enforces RBAC (member/viewer 403) and legal-entity le_scope isolation across all guided endpoints', async () => {
    const o = await setupOrg('rbac-scope');

    await o.exec<HrWritten>(o.owner, 'hr.payroll.employee.add', {
      legalEntityId: o.legalEntityId,
      displayName: 'Scoped Employee S42',
      employment: {
        effectiveFrom: '2026-01-01',
        contractType: 'indefinite',
        baseWage: '14000000',
        region: 'I',
      },
    });
    const run = await o.exec<HrRunWritten>(o.owner, 'hr.payroll.run.open', {
      month: '2026-09',
      legalEntityId: o.legalEntityId,
    });

    // Member & viewer denied 403 on all guided endpoints.
    for (const nonManager of [o.member, o.viewer]) {
      await expect(
        o.query(nonManager, 'hr.payroll.guided.state', { runId: run.runId }, asUser(nonManager)),
      ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
      await expect(
        o.query(nonManager, 'hr.payroll.guided.ai_status', {}, asUser(nonManager)),
      ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
      await expect(
        o.query(nonManager, 'hr.payroll.guided.brief', { runId: run.runId }, asUser(nonManager)),
      ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
      await expect(
        o.exec(nonManager, 'hr.payroll.guided.sync_all', { runId: run.runId }, asMfa(nonManager)),
      ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
      await expect(
        o.exec(
          nonManager,
          'hr.payroll.guided.publish_payslips',
          { runId: run.runId },
          asMfa(nonManager),
        ),
      ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    }

    // Legal-entity `le_scope` isolation: admin restricted to `branch.id` gets 403 on `o.legalEntityId` / `run.runId`.
    const branch = await o.exec<{ id: string }>(o.owner, 'kernel.legal_entity.create', {
      name: 'Chi nhanh S42 Scope',
      kind: 'branch',
      taxCode: null,
      parentId: o.legalEntityId,
    });

    const adminDb = createDb(adminPool);
    await adminDb.transaction().execute(async (trx) => {
      await sql`SELECT ludy_kernel.ctx_write(jsonb_build_object(
        'v', 1, 'org', ${o.orgId}::uuid, 'actor', 'user', 'user', ${o.admin}::uuid,
        'role', 'admin', 'le_scope', jsonb_build_array(${branch.id}::text), 'flags', '[]'::jsonb
      ))`.execute(trx);
      await sql`SET LOCAL ROLE ludy_tenant`.execute(trx);

      const scopedCtx = {
        trx,
        orgId: o.orgId,
        actor: asUser(o.admin),
        role: 'admin' as const,
        query: async () => ({ status: 'not_installed' as const, module: 'finance' }),
        reviserOf: () => null,
        agent: null,
        memberVy: null,
        installed: () => false,
        command: () => null,
        audit: () => undefined,
        emit: async () => randomUUID(),
        activity: async () => undefined,
        permissionEntity: () => undefined,
        now: new Date(),
      };

      await expect(
        payrollGuidedState.handler(
          scopedCtx as unknown as Parameters<typeof payrollGuidedState.handler>[0],
          { month: '2026-09', legalEntityId: o.legalEntityId },
        ),
      ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

      await expect(
        payrollGuidedSyncAll.handler(
          scopedCtx as unknown as Parameters<typeof payrollGuidedSyncAll.handler>[0],
          { month: '2026-09', legalEntityId: o.legalEntityId },
        ),
      ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

      // Under ludy_tenant RLS, out-of-scope payroll_run is hidden by le_scope policy -> 404 HR_RUN_NOT_FOUND.
      await expect(
        payrollGuidedPublishPayslips.handler(
          scopedCtx as unknown as Parameters<typeof payrollGuidedPublishPayslips.handler>[0],
          { runId: run.runId, publishReceipts: true, sendEmails: false, notifyChat: false },
        ),
      ).rejects.toMatchObject({ code: 'HR_RUN_NOT_FOUND', status: 404 });
    });
  }, 60_000);

  it('handles two-decimal BHXH leave, zero BHXH/unpaid manual overrides, and exact Stage 6B manual-override pending counts', async () => {
    const o = await setupOrg('vn-bhxh');
    const empA = await o.exec<HrWritten>(o.owner, 'hr.payroll.employee.add', {
      legalEntityId: o.legalEntityId,
      displayName: 'Tran Thi TwoDecimal',
      birthDate: '1994-03-10',
      phone: '0901111222',
      address: '10 Nguyen Hue, Q1, HCMC',
      emergencyContact: 'Tran Van Ba - 0900000222',
      identityNumber: '079092000111',
      taxCode: '8000001111',
      insuranceNumber: '7900001112',
      bankCode: 'VCB',
      accountNumber: '190011112222',
      employment: {
        effectiveFrom: '2026-01-01',
        contractType: 'indefinite',
        baseWage: '15000000',
        region: 'I',
      },
    });

    const empB = await o.exec<HrWritten>(o.owner, 'hr.payroll.employee.add', {
      legalEntityId: o.legalEntityId,
      displayName: 'Pham Van Retro',
      birthDate: '1993-07-18',
      phone: '0902222333',
      address: '20 Le Loi, Q1, HCMC',
      emergencyContact: 'Pham Thi Me - 0900000333',
      identityNumber: '079092000222',
      taxCode: '8000002222',
      insuranceNumber: '7900002222',
      bankCode: 'TCB',
      accountNumber: '190022223333',
      employment: {
        effectiveFrom: '2026-01-01',
        contractType: 'indefinite',
        baseWage: '16000000',
        region: 'I',
      },
    });

    // 1. Seed a valid two-decimal approved BHXH sickness entry (1.25 days) on 2026-10 for empA,
    //    plus 2 unpaid leave days for empB to test zero-waiver override preservation.
    await o.exec(o.owner, 'hr.payroll.leave.set', {
      employeeId: empA.employeeId,
      month: '2026-10',
      kind: 'sickness_bhxh',
      days: '1.25',
      approved: true,
    });
    await o.exec(o.owner, 'hr.payroll.leave.set', {
      employeeId: empB.employeeId,
      month: '2026-10',
      kind: 'unpaid_leave',
      days: '2',
      approved: true,
    });

    const opened = await o.exec<HrRunWritten>(o.owner, 'hr.payroll.run.open', {
      month: '2026-10',
      legalEntityId: o.legalEntityId,
    });

    // Both guided.state and guided.brief must handle two-decimal BHXH leave without throwing 422.
    // On this untouched/pre-deploy-format draft line (`unpaidLeaveFromLedger: false, '0'`, no override marker),
    // empB's 2 unpaid leave days MUST be detected as unsynced (Step 1) and applied by `sync_all`.
    const stateTwoDec = await o.query<HrPayrollGuidedStateResult>(
      o.admin,
      'hr.payroll.guided.state',
      { runId: opened.runId },
    );
    expect(stateTwoDec.inputs.run.runId).toBe(opened.runId);
    expect(stateTwoDec.recommendedStep).toBe(1);
    const unsyncedBeforeFirstSync = stateTwoDec.variance.checks.find(
      (c) => c.code === 'guided_unsynced_inputs',
    )!;
    expect(unsyncedBeforeFirstSync.count).toBeGreaterThanOrEqual(1);
    const briefTwoDec = await o.query<HrPayrollGuidedBriefResult>(
      o.admin,
      'hr.payroll.guided.brief',
      { runId: opened.runId },
    );
    expect(briefTwoDec.ai.ok).toBe(false);

    // Sync once so empB picks up unpaid_leave = '2' (fromLedger = true) while empA already has 1.25 BHXH days.
    await o.exec<HrPayrollGuidedSyncAllResult>(o.owner, 'hr.payroll.guided.sync_all', {
      runId: opened.runId,
    });

    // 2. Override empA's sicknessBhxhDays to '0' AND waive empB's unpaidLeaveDays to '0':
    //    sync_all must preserve both zero overrides and state must not pin to Step 1.
    const sheetBeforeOverride = await o.query<HrRunSheet>(o.owner, 'hr.payroll.run.sheet', {
      runId: opened.runId,
    });
    const empALine = sheetBeforeOverride.lines.find((l) => l.employeeId === empA.employeeId)!;
    const empBLine = sheetBeforeOverride.lines.find((l) => l.employeeId === empB.employeeId)!;
    expect(empALine.inputs.sicknessBhxhDays).toBe('1.25');
    expect(empBLine.inputs.unpaidLeaveDays).toBe('2');
    expect(empBLine.inputs.unpaidLeaveFromLedger).toBe(true);

    await o.exec(o.owner, 'hr.payroll.line.inputs.set', {
      lineId: empALine.id,
      inputs: { sicknessBhxhDays: '0' },
    });
    await o.exec(o.owner, 'hr.payroll.line.inputs.set', {
      lineId: empBLine.id,
      inputs: { unpaidLeaveDays: '0' },
    });

    const syncZeroOverrides = await o.exec<HrPayrollGuidedSyncAllResult>(
      o.owner,
      'hr.payroll.guided.sync_all',
      { runId: opened.runId },
    );
    const leaveSync = syncZeroOverrides.sources.find((s) => s.source === 'leave')!;
    expect(leaveSync.skippedManualOverrides).toBe(2);

    const sheetAfterZeroOverrides = await o.query<HrRunSheet>(o.owner, 'hr.payroll.run.sheet', {
      runId: opened.runId,
    });
    expect(
      sheetAfterZeroOverrides.lines.find((l) => l.employeeId === empA.employeeId)!.inputs
        .sicknessBhxhDays,
    ).toBe('0');
    const empBAfterWaive = sheetAfterZeroOverrides.lines.find(
      (l) => l.employeeId === empB.employeeId,
    )!;
    expect(empBAfterWaive.inputs.unpaidLeaveDays).toBe('0');
    expect(empBAfterWaive.inputs.unpaidLeaveFromLedger).toBe(false);
    expect(empBAfterWaive.inputs.unpaidLeaveManualOverride).toBe(true);

    const stateAfterZeroOverrides = await o.query<HrPayrollGuidedStateResult>(
      o.admin,
      'hr.payroll.guided.state',
      { runId: opened.runId },
    );
    const unsyncedAfterZeroOverrides = stateAfterZeroOverrides.variance.checks.find(
      (c) => c.code === 'guided_unsynced_inputs',
    )!;
    expect(unsyncedAfterZeroOverrides.count).toBe(0);
    // Manual leave overrides differ from the leave ledger, so Step 2 review is recommended (not pinned to Step 1).
    expect(stateAfterZeroOverrides.recommendedStep).toBe(2);

    // 3. Stage 6B installment-1 manual override on empA must NOT double-count and hide empB's pending retro_pay.
    // Set manual advance override on empA BEFORE final approval so approve_final preserves the override and leaves
    // installment #1 unlinked (`payroll_run_id IS NULL`) while empB has a pending approved retro_pay.
    await o.exec(o.owner, 'hr.payroll.line.inputs.set', {
      lineId: empALine.id,
      inputs: { advance: '300000' },
    });
    const advReqId = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.salary_advance_request
         (org_id, id, legal_entity_id, employee_id, month, amount, status, installment_months, created_by)
       VALUES ($1, $2, $3, $4, '2026-10', '2000000', 'pending_l1', 2, $5)`,
      [o.orgId, advReqId, o.legalEntityId, empA.employeeId, o.owner],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.salary_advance_installment
         (org_id, legal_entity_id, request_id, employee_id, installment_no, month, amount, status, created_by)
       VALUES ($1, $2, $3, $4, 1, '2026-10', '1000000', 'scheduled', $5),
              ($1, $2, $3, $4, 2, '2026-11', '1000000', 'scheduled', $5)`,
      [o.orgId, o.legalEntityId, advReqId, empA.employeeId, o.owner],
    );
    await o.exec(o.admin, 'hr.salary_advance.approve_l1', { requestId: advReqId });
    await o.exec(o.admin, 'hr.salary_advance.approve_final', { requestId: advReqId });
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_adjustment_item
         (org_id, legal_entity_id, employee_id, month, kind, amount, status, created_by)
       VALUES ($1, $2, $3, '2026-10', 'retro_pay', '500000', 'approved', $4)`,
      [o.orgId, o.legalEntityId, empB.employeeId, o.owner],
    );

    const stateAdvVsRetro = await o.query<HrPayrollGuidedStateResult>(
      o.admin,
      'hr.payroll.guided.state',
      { runId: opened.runId },
    );
    // Pending total is 2 (empA installment #1 + empB retro_pay); only 1 (empA advance) is overridden, so 1 remains actionable!
    expect(stateAdvVsRetro.inputs.sources.stage6bPendingSync).toBe(2);
    const unsyncedAdvVsRetro = stateAdvVsRetro.variance.checks.find(
      (c) => c.code === 'guided_unsynced_inputs',
    )!;
    expect(unsyncedAdvVsRetro.count).toBe(1);
    expect(stateAdvVsRetro.recommendedStep).toBe(1);

    // Syncing now links empB's retro_pay while preserving empA's manual advance override.
    await o.exec<HrPayrollGuidedSyncAllResult>(o.owner, 'hr.payroll.guided.sync_all', {
      runId: opened.runId,
    });

    // 4. Stage 6B expenseReimbursement manual override on empA (without overriding retroPay) subtracts empA's pending expense.
    await adminPool.query(
      `INSERT INTO ludy_hr.staff_expense_claim
         (org_id, legal_entity_id, employee_id, category, expense_on, amount, status, settlement_mode, settlement_month, settled_at, created_by)
       VALUES ($1, $2, $3, 'client_hospitality', '2026-10-15', '400000', 'approved', 'payroll_reimbursement', '2026-10', now(), $4)`,
      [o.orgId, o.legalEntityId, empA.employeeId, o.owner],
    );
    await o.exec(o.owner, 'hr.payroll.line.inputs.set', {
      lineId: empALine.id,
      inputs: { expenseReimbursement: '150000' },
    });

    const stateReimbOverride = await o.query<HrPayrollGuidedStateResult>(
      o.admin,
      'hr.payroll.guided.state',
      { runId: opened.runId },
    );
    // Both pending items (empA installment #1 + empA staff expense) are covered by empA's manual overrides -> actionable = 0.
    // Because empA carries `stage6b_manual_override` flag (`flaggedCount === 1`), Step 2 is recommended for review.
    expect(stateReimbOverride.inputs.sources.stage6bPendingSync).toBe(2);
    const unsyncedAfterReimb = stateReimbOverride.variance.checks.find(
      (c) => c.code === 'guided_unsynced_inputs',
    )!;
    expect(unsyncedAfterReimb.count).toBe(0);
    expect(stateReimbOverride.recommendedStep).toBe(2);
  }, 60_000);

  it('preserves zero unpaid leave from timekeeping import and attendance rollup, and flags unsynced VN attendance pay before sync_all', async () => {
    const o = await setupOrg('vn-att-imp');
    const empImport = await o.exec<HrWritten>(o.owner, 'hr.payroll.employee.add', {
      legalEntityId: o.legalEntityId,
      displayName: 'Le Thi ImportZero',
      userId: o.staffEmail,
      birthDate: '1994-05-12',
      phone: '0903333444',
      address: '30 Pasteur, Q1, HCMC',
      emergencyContact: 'Le Van Ba - 0900000444',
      identityNumber: '079092000333',
      taxCode: '8000003331',
      insuranceNumber: '7900003333',
      bankCode: 'VCB',
      accountNumber: '190033334444',
      employment: {
        effectiveFrom: '2026-01-01',
        contractType: 'indefinite',
        baseWage: '15000000',
        region: 'I',
      },
    });
    const empRollup = await o.exec<HrWritten>(o.owner, 'hr.payroll.employee.add', {
      legalEntityId: o.legalEntityId,
      displayName: 'Hoang Van RollupZero',
      birthDate: '1993-08-20',
      phone: '0904444555',
      address: '40 Hai Ba Trung, Q1, HCMC',
      emergencyContact: 'Hoang Thi Me - 0900000555',
      identityNumber: '079092000444',
      taxCode: '8000004444',
      insuranceNumber: '7900004444',
      bankCode: 'TCB',
      accountNumber: '190044445555',
      employment: {
        effectiveFrom: '2026-01-01',
        contractType: 'indefinite',
        baseWage: '16000000',
        region: 'I',
      },
    });

    // 1. Active attendance bonus policy + 1 completed attendance log for empRollup in 2026-11
    //    (workingDays: '1' so 1 completed log yields 0 unpaid days on rollup AND qualifies for bonus).
    await o.exec(o.owner, 'hr.payroll.attendance_bonus_policy.create', {
      legalEntityId: o.legalEntityId,
      name: 'Chuyen can S42',
      bonusAmount: '500000',
      maxLateCount: 5,
      maxEarlyLeaveCount: 5,
      maxUnpaidLeaveDays: '5',
      minWorkedDays: '1',
      allowMissingCheckout: false,
      effectiveFrom: '2026-01-01',
    });
    await adminPool.query(
      `INSERT INTO ludy_hr.attendance_log
         (org_id, legal_entity_id, employee_id, work_date, checked_in_at, checked_out_at, check_in_method, worked_minutes, status)
       VALUES ($1, $2, $3, '2026-11-02', '2026-11-02T01:00:00Z', '2026-11-02T10:00:00Z', 'web', 480, 'present')`,
      [o.orgId, o.legalEntityId, empRollup.employeeId],
    );

    const run = await o.exec<HrRunWritten>(o.owner, 'hr.payroll.run.open', {
      month: '2026-11',
      legalEntityId: o.legalEntityId,
      workingDays: '1',
    });

    // 2. Before sync_all: run.open did NOT apply attendance pay; guided.state MUST flag unsynced attendance pay and recommend Step 1.
    const stateBeforeAttSync = await o.query<HrPayrollGuidedStateResult>(
      o.admin,
      'hr.payroll.guided.state',
      { runId: run.runId },
    );
    expect(stateBeforeAttSync.recommendedStep).toBe(1);
    const unsyncedAttCheck = stateBeforeAttSync.variance.checks.find(
      (c) => c.code === 'guided_unsynced_inputs',
    )!;
    expect(unsyncedAttCheck.count).toBeGreaterThanOrEqual(1);

    // Sync via guided.sync_all -> applies attendance bonus and clears unsynced attendance pay.
    await o.exec<HrPayrollGuidedSyncAllResult>(o.owner, 'hr.payroll.guided.sync_all', {
      runId: run.runId,
    });
    const stateAfterAttSync = await o.query<HrPayrollGuidedStateResult>(
      o.admin,
      'hr.payroll.guided.state',
      { runId: run.runId },
    );
    expect(
      stateAfterAttSync.variance.checks.find((c) => c.code === 'guided_unsynced_inputs')!.count,
    ).toBe(0);
    expect(stateAfterAttSync.recommendedStep).toBe(3);

    // 3. Seed 2 unpaid leave days in ledger for BOTH employees, sync them, then override to '0' via
    //    (a) hr.payroll.run.import_timekeeping for empImport and (b) hr.attendance.rollup_to_payroll for empRollup.
    await o.exec(o.owner, 'hr.payroll.leave.set', {
      employeeId: empImport.employeeId,
      month: '2026-11',
      kind: 'unpaid_leave',
      days: '2',
      approved: true,
    });
    await o.exec(o.owner, 'hr.payroll.leave.set', {
      employeeId: empRollup.employeeId,
      month: '2026-11',
      kind: 'unpaid_leave',
      days: '2',
      approved: true,
    });
    await o.exec<HrPayrollGuidedSyncAllResult>(o.owner, 'hr.payroll.guided.sync_all', {
      runId: run.runId,
    });

    const sheetAfterLeave = await o.query<HrRunSheet>(o.owner, 'hr.payroll.run.sheet', {
      runId: run.runId,
    });
    const impLine = sheetAfterLeave.lines.find((l) => l.employeeId === empImport.employeeId)!;
    expect(impLine.inputs.unpaidLeaveDays).toBe('2');

    await o.exec(o.owner, 'hr.payroll.run.import_timekeeping', {
      runId: run.runId,
      rows: [
        {
          lineId: impLine.id,
          unpaidLeaveDays: '0',
          daysNotEmployed: '0',
          nightHours: '0',
          overtime: [],
        },
      ],
    });
    await o.exec(o.owner, 'hr.attendance.rollup_to_payroll', {
      runId: run.runId,
    });

    // guided.state must NOT flag either employee's '0' unpaid leave as unsynced, and recommends Step 2 review
    // because the preserved '0' overrides differ from the 2-day unpaid leave ledger; sync_all preserves both '0's.
    const stateAfterZeroWriters = await o.query<HrPayrollGuidedStateResult>(
      o.admin,
      'hr.payroll.guided.state',
      { runId: run.runId },
    );
    expect(
      stateAfterZeroWriters.variance.checks.find((c) => c.code === 'guided_unsynced_inputs')!.count,
    ).toBe(0);
    expect(stateAfterZeroWriters.recommendedStep).toBe(2);

    const syncAfterZeroWriters = await o.exec<HrPayrollGuidedSyncAllResult>(
      o.owner,
      'hr.payroll.guided.sync_all',
      { runId: run.runId },
    );
    const leaveRes = syncAfterZeroWriters.sources.find((s) => s.source === 'leave')!;
    expect(leaveRes.skippedManualOverrides).toBe(2);

    const sheetFinal = await o.query<HrRunSheet>(o.owner, 'hr.payroll.run.sheet', {
      runId: run.runId,
    });
    expect(
      sheetFinal.lines.find((l) => l.employeeId === empImport.employeeId)!.inputs.unpaidLeaveDays,
    ).toBe('0');
    expect(
      sheetFinal.lines.find((l) => l.employeeId === empRollup.employeeId)!.inputs.unpaidLeaveDays,
    ).toBe('0');

    // 4. Approving a sickness_bhxh leave request for empImport must NOT undo empImport's unpaid-leave '0' waiver,
    //    and a subsequent partial `line.inputs.set` omitting `unpaidLeaveDays` must preserve synced/overridden unpaid days.
    const sickReq = await o.exec<{ requestId: string }>(
      o.staffEmail,
      'hr.self.leave.request_submit',
      {
        kind: 'sickness_bhxh',
        startOn: '2026-11-10',
        endOn: '2026-11-10',
        days: '1',
        reason: 'Sickness after unpaid waiver',
      },
      asUser(o.staffEmail),
    );
    await o.exec(o.owner, 'hr.leave_request.approve_final', {
      requestId: sickReq.requestId,
      note: 'Approved sickness',
    });
    const sheetAfterSickApprove = await o.query<HrRunSheet>(o.owner, 'hr.payroll.run.sheet', {
      runId: run.runId,
    });
    const impAfterSick = sheetAfterSickApprove.lines.find(
      (l) => l.employeeId === empImport.employeeId,
    )!;
    expect(impAfterSick.inputs.sicknessBhxhDays).toBe('1');
    expect(impAfterSick.inputs.unpaidLeaveDays).toBe('0');
    expect(impAfterSick.inputs.unpaidLeaveManualOverride).toBe(true);

    // Subsequent sync_all must continue preserving empImport's '0' unpaid-leave waiver after sickness approval.
    const syncAfterSick = await o.exec<HrPayrollGuidedSyncAllResult>(
      o.owner,
      'hr.payroll.guided.sync_all',
      { runId: run.runId },
    );
    expect(syncAfterSick.sources.find((s) => s.source === 'leave')!.skippedManualOverrides).toBe(2);

    // Partial line.inputs.set omitting `unpaidLeaveDays` on a synced line must keep its synced days intact.
    await o.exec(o.owner, 'hr.payroll.run.sync_leave', { runId: run.runId });
    const sheetSyncedAgain = await o.query<HrRunSheet>(o.owner, 'hr.payroll.run.sheet', {
      runId: run.runId,
    });
    const syncedImpLine = sheetSyncedAgain.lines.find(
      (l) => l.employeeId === empImport.employeeId,
    )!;
    expect(syncedImpLine.inputs.unpaidLeaveDays).toBe('2');
    expect(syncedImpLine.inputs.unpaidLeaveFromLedger).toBe(true);
    await o.exec(o.owner, 'hr.payroll.line.inputs.set', {
      lineId: syncedImpLine.id,
      inputs: { bonus: '100000' },
    });
    const sheetAfterPartialEdit = await o.query<HrRunSheet>(o.owner, 'hr.payroll.run.sheet', {
      runId: run.runId,
    });
    const impAfterPartial = sheetAfterPartialEdit.lines.find(
      (l) => l.employeeId === empImport.employeeId,
    )!;
    expect(impAfterPartial.inputs.unpaidLeaveDays).toBe('2');
    expect(impAfterPartial.inputs.unpaidLeaveFromLedger).toBe(true);
    expect(impAfterPartial.inputs.unpaidLeaveManualOverride).toBeUndefined();
  }, 60_000);
});
