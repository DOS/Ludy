// SPDX-License-Identifier: AGPL-3.0-only
// Stage 42 S42-2 PostgreSQL 17 DB integration tests (#12351):
// 1. VN & Global Mode Ly guided payroll pre-approval checks & brief (`hr.payroll.guided.ai_status`,
//    `hr.payroll.guided.brief_read`, `hr.payroll.guided.brief_audit`, `generateHrGuidedPayrollBrief`):
//    - 100% deterministic `llmCost: 0` parity with AI off (zero `ctx.openMany` unsealing).
//    - Strict `E1..En` & `D1..Dn` pseudonymization (zero raw employee/department/company names,
//      UUIDs, bank accounts, or PII in `brief_read.source` or WORM `audit_event`).
//    - Metered AI brief via `withAiScope` + `DraftBudget` + `guardAiMeter`, plus clean fallbacks
//      for budget exhaustion (`reason: 'budget'`), kill-switch (`reason: 'off'`), and prompt leak
//      (`PayrollPromptLeakError` -> `reason: 'refused'`).
//    - Global Mode zero VN BHXH/Mau 08 leak + `vn_statutory_leak_guard` blocking detection.
// 2. RBAC (`member`/`viewer` 403) + cross-org & narrow `le_scope` isolation (403).
// 3. 2 strictly content-free Vy guided payroll watches in `hr.today`:
//    - `hr-guided-payroll-ready-to-review` -> `/hr/payroll?mode=guided&step=2&runId=<id>`
//    - `hr-guided-payroll-payslips-unpublished` -> `/hr/payroll?mode=guided&step=3&runId=<id>`
//    - Zero employee names, zero salary amounts, zero PII; hidden from `member`/`viewer`;
//      scoped to caller's `le_scope`; auto-clears once inputs/blockers resolve or payslips publish.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { sql } from 'kysely';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  AiBudgetExhaustedError,
  InboxReader,
  PayrollPromptLeakError,
  askGuidedPayrollBrief,
  metered,
  type AiMeter,
} from '@ludy/agent';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type {
  HrPayrollGuidedAiStatusResult,
  HrPayrollGuidedBriefAuditInput,
  HrPayrollGuidedBriefAsk,
  HrPayrollGuidedPublishPayslipsResult,
  HrPayrollGuidedStateResult,
  HrPayrollGuidedSyncAllResult,
  HrRunSheet,
  HrRunWritten,
  HrWritten,
  TodayItem,
} from '@ludy/kernel-contract';
import {
  CredentialVault,
  DomainError,
  Runtime,
  SUBJECT_WRAP_INFO,
  SubjectVault,
  parseVaultKey,
  type UserActor,
} from '@ludy/kernel-runtime';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import {
  evaluateGuidedPayrollChecks,
  hrCommands,
  hrQueries,
  hrToday,
  loadGuidedPayrollTodayWatchSignals,
  payrollGuidedBriefAudit,
  payrollGuidedBriefRead,
  type HrGuidedPayrollBriefSourceData,
} from '@ludy/mod-hr';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import {
  generateHrGuidedPayrollBrief,
  hrGuidedPayrollAi,
  type HrGuidedPayrollBriefPorts,
} from '../src/hr-guided-payroll-ai.ts';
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

suite('HR Stage 42 S42-2 Ly Guided Payroll AI Brief & Content-Free Vy Watches (#12351)', () => {
  const dbName = `ludy_test_hr42s2_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let appUrl = '';
  let adminPool: pg.Pool;
  let appPool: pg.Pool;
  let rt: Runtime;

  const root = parseVaultKey(randomBytes(32).toString('base64'));
  const subjectVault = new SubjectVault(
    new CredentialVault([root]).deriveKeys(SUBJECT_WRAP_INFO),
  );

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
        issuer: 'hr42s2',
        subject: `${role}-${tag}`,
        email: `${role}-${tag}@hr42s2.test`,
        name,
      });

    const owner = await person('owner', `Owner S42S2 ${tag}`);
    const admin = await person('admin', `Admin S42S2 ${tag}`);
    const member = await person('member', `Member S42S2 ${tag}`);
    const viewer = await person('viewer', `Viewer S42S2 ${tag}`);

    const { orgId } = await createOrg(rt, asMfa(owner), `Org S42S2 ${tag}`, undefined, undefined, locale);
    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'admin'),
              ($1, $3, 'member'),
              ($1, $4, 'viewer')`,
      [orgId, admin, member, viewer],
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

    const briefPorts = (userId: string, overrideStopped?: () => Promise<boolean>): HrGuidedPayrollBriefPorts => ({
      read: (inp: HrPayrollGuidedBriefAsk) =>
        query<HrGuidedPayrollBriefSourceData>(userId, 'hr.payroll.guided.brief_read', inp),
      isAiStopped:
        overrideStopped ??
        (async () =>
          (await query<HrPayrollGuidedAiStatusResult>(userId, 'hr.payroll.guided.ai_status', {}))
            .aiStopped),
      record: (auditInput: HrPayrollGuidedBriefAuditInput) =>
        exec(userId, 'hr.payroll.guided.brief_audit', auditInput),
    });

    return {
      tag,
      orgId,
      legalEntityId,
      owner,
      admin,
      member,
      viewer,
      exec,
      query,
      briefPorts,
    };
  }

  it('VN guided payroll: pseudonymized brief_read (E1..En/D1..Dn), AI-off parity, metered AI brief, budget/kill-switch/leak fallbacks, zero-PII audit, and content-free Vy watches auto-clear', async () => {
    const o = await setupOrg('vn-s42s2');

    // Create a secret department (for D1..Dn aliasing & leak check) plus common-word departments
    // ("Payroll", "Nhân sự") to verify schema-keyword filtering prevents false-positive refusals.
    const deptRes = await o.exec<{ departmentId: string }>(o.owner, 'hr.department.add', {
      legalEntityId: o.legalEntityId,
      name: 'Secret Engineering Department S42',
      payFunction: 'admin',
    });
    await o.exec<{ departmentId: string }>(o.owner, 'hr.department.add', {
      legalEntityId: o.legalEntityId,
      name: 'Payroll',
      payFunction: 'admin',
    });
    await o.exec<{ departmentId: string }>(o.owner, 'hr.department.add', {
      legalEntityId: o.legalEntityId,
      name: 'Nhân sự',
      payFunction: 'admin',
    });

    const emp1 = await o.exec<HrWritten>(o.owner, 'hr.payroll.employee.add', {
      legalEntityId: o.legalEntityId,
      departmentId: deptRes.departmentId,
      displayName: 'Tran Minh Khang S42S2',
      birthDate: '1994-06-10',
      phone: '0909123456',
      address: '45 Nguyen Hue, Q1, HCMC',
      emergencyContact: 'Tran Van Ba - 0900000222',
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

    const emp2 = await o.exec<HrWritten>(o.owner, 'hr.payroll.employee.add', {
      legalEntityId: o.legalEntityId,
      departmentId: deptRes.departmentId,
      displayName: 'Pham Thi Missing S42S2',
      employment: {
        effectiveFrom: '2026-01-01',
        contractType: 'indefinite',
        baseWage: '15000000',
        region: 'I',
      },
    });

    // Baseline 2026-08 run (approved + payslips published so it does not trigger unpublished watch).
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
    await o.exec<HrPayrollGuidedPublishPayslipsResult>(
      o.owner,
      'hr.payroll.guided.publish_payslips',
      { runId: augRun.runId, publishReceipts: true, sendEmails: false, notifyChat: false },
    );

    // Give emp1 a +35% raise effective 2026-09-01 to trigger >= 20% variance outlier.
    await o.exec(o.owner, 'hr.payroll.employment.add', {
      employeeId: emp1.employeeId,
      effectiveFrom: '2026-09-01',
      contractType: 'indefinite',
      baseWage: '24300000',
      region: 'I',
    });

    // Open & sync 2026-09 draft run.
    const syncSep = await o.exec<HrPayrollGuidedSyncAllResult>(
      o.owner,
      'hr.payroll.guided.sync_all',
      { month: '2026-09', legalEntityId: o.legalEntityId, openIfMissing: true },
    );

    // 1. Verify `brief_read` performs ZERO SubjectVault unsealing and emits strictly E1..En / D1..Dn.
    const openSpy = vi.spyOn(subjectVault, 'open');
    const unwrapSpy = vi.spyOn(subjectVault, 'unwrap');

    const aiStatus = await o.query<HrPayrollGuidedAiStatusResult>(
      o.admin,
      'hr.payroll.guided.ai_status',
      {},
    );
    expect(typeof aiStatus.aiStopped).toBe('boolean');
    expect(typeof aiStatus.aiBudgetSpent).toBe('boolean');

    const briefSource = await o.query<HrGuidedPayrollBriefSourceData>(
      o.admin,
      'hr.payroll.guided.brief_read',
      { runId: syncSep.runId, lang: 'vi' },
    );
    expect(openSpy).not.toHaveBeenCalled();
    expect(unwrapSpy).not.toHaveBeenCalled();

    const sourceJson = JSON.stringify(briefSource.source);
    expect(sourceJson).not.toContain('Tran Minh Khang S42S2');
    expect(sourceJson).not.toContain('Pham Thi Missing S42S2');
    expect(sourceJson).not.toContain('Secret Engineering Department S42');
    expect(sourceJson).not.toContain(RAW_CCCD_VN);
    expect(sourceJson).not.toContain(RAW_BANK_VN);
    expect(sourceJson).not.toContain(emp1.employeeId);
    expect(sourceJson).not.toContain(emp2.employeeId);
    expect(sourceJson).not.toContain(deptRes.departmentId);
    expect(briefSource.source.departments.length).toBe(1);
    expect(briefSource.source.departments[0]!.alias).toBe('D1');
    expect(briefSource.source.employees.every((e) => /^E\d+$/.test(e.alias))).toBe(true);
    expect(briefSource.forbiddenTerms).toEqual(
      expect.arrayContaining([
        'Tran Minh Khang S42S2',
        'Pham Thi Missing S42S2',
        'Secret Engineering Department S42',
      ]),
    );
    expect(briefSource.forbiddenTerms).not.toContain('Payroll');
    expect(briefSource.forbiddenTerms).not.toContain('Nhân sự');

    // 2. AI-off deterministic brief (`llmCost: 0` parity).
    const offBrief = await generateHrGuidedPayrollBrief(
      hrGuidedPayrollAi(null, new DraftBudget()),
      o.briefPorts(o.owner),
      rt,
      o.orgId,
      asMfa(o.owner),
      { runId: syncSep.runId, lang: 'vi' },
    );
    expect(offBrief.ai).toEqual({ ok: false, reason: 'off' });
    expect(offBrief.tainted).toBe(true);
    expect(offBrief.humanApprovalRequired).toBe(true);
    expect(offBrief.checks).toHaveLength(4);
    expect(offBrief.checks.every((c) => c.llmCost === 0)).toBe(true);
    expect(offBrief.checks.find((c) => c.code === 'guided_onboarding_payroll_blockers')?.count).toBe(1);
    expect(offBrief.checks.find((c) => c.code === 'guided_variance_outlier')?.count).toBeGreaterThanOrEqual(1);

    // 3. Metered AI brief via withAiScope + AiMeter + askGuidedPayrollBrief (proves metering,
    //    strictly pseudonymized prompt with E1..En / D1..Dn, and zero raw PII reaching the model).
    const meterEvents: string[] = [];
    const testMeter: AiMeter = {
      admit: async (call) => {
        meterEvents.push(`admit:${call.feature}`);
      },
      record: async (call) => {
        meterEvents.push(`record:${call.feature}`);
      },
    };
    const aiBrief = await generateHrGuidedPayrollBrief(
      hrGuidedPayrollAi(
        {
          hrGuidedPayrollBrief: (briefInput, opts) =>
            askGuidedPayrollBrief(briefInput, {
              forbidden: opts?.forbidden,
              generate: async ({ prompt }) => {
                // Verify prompt sent to model has zero real names, department names, CCCD, bank, or UUIDs.
                expect(prompt).not.toContain('Tran Minh Khang S42S2');
                expect(prompt).not.toContain('Pham Thi Missing S42S2');
                expect(prompt).not.toContain('Secret Engineering Department S42');
                expect(prompt).not.toContain(RAW_CCCD_VN);
                expect(prompt).not.toContain(RAW_BANK_VN);
                expect(prompt).not.toContain(emp1.employeeId);
                expect(prompt).not.toContain(deptRes.departmentId);
                expect(prompt).toContain('D1');
                expect(prompt).toContain('E1');
                const res = await metered('hr.guided_payroll_brief', async () => ({
                  output: {
                    summary: `Chạy lương 2026-09 (VND) tại D1 có ${briefSource.source.headcount} nhân sự, tổng thực lĩnh ${briefSource.source.totalNet} VND.`,
                    highlights: [
                      'Có nhân sự tại D1 thiếu hồ sơ trả lương và biến động thực lĩnh từ 20% trở lên.',
                    ],
                    nextActions: [
                      'Hoàn tất rà soát trước khi người phụ trách duyệt bảng lương bằng MFA.',
                    ],
                  },
                  usage: { inputTokens: 180, outputTokens: 70 },
                }));
                return { output: res.output, usage: res.usage };
              },
            }),
        },
        new DraftBudget(),
      ),
      o.briefPorts(o.owner, async () => false),
      rt,
      o.orgId,
      asMfa(o.owner),
      { runId: syncSep.runId, lang: 'vi' },
      testMeter,
    );
    expect(aiBrief.ai).toEqual({ ok: true, reason: 'ok' });
    expect(aiBrief.tainted).toBe(true);
    expect(aiBrief.humanApprovalRequired).toBe(true);
    expect(aiBrief.summary).toContain('D1');
    expect(meterEvents).toEqual([
      'admit:hr.guided_payroll_brief',
      'record:hr.guided_payroll_brief',
    ]);

    // 4. Budget exhaustion -> graceful fallback (`reason: 'budget'`, deterministic checks preserved).
    const budgetReader = new InboxReader(
      { baseURL: 'http://127.0.0.1:0/v1', apiKey: 'test', model: 'test', timeoutMs: 5000 },
      {
        hrGuidedPayrollBrief: async () => {
          throw new AiBudgetExhaustedError('org', null);
        },
      },
    );
    const budgetBrief = await generateHrGuidedPayrollBrief(
      hrGuidedPayrollAi(
        { hrGuidedPayrollBrief: budgetReader.hrGuidedPayrollBrief.bind(budgetReader) },
        new DraftBudget(),
      ),
      o.briefPorts(o.owner, async () => false),
      rt,
      o.orgId,
      asMfa(o.owner),
      { runId: syncSep.runId, lang: 'en' },
      testMeter,
    );
    expect(budgetBrief.ai).toEqual({ ok: false, reason: 'budget' });
    expect(budgetBrief.checks).toHaveLength(4);
    expect(budgetBrief.checks.every((c) => c.llmCost === 0)).toBe(true);

    // 5. PayrollPromptLeakError -> refused fallback (`reason: 'refused'`).
    const leakReader = new InboxReader(
      { baseURL: 'http://127.0.0.1:0/v1', apiKey: 'test', model: 'test', timeoutMs: 5000 },
      {
        hrGuidedPayrollBrief: async () => {
          throw new PayrollPromptLeakError();
        },
      },
    );
    const leakBrief = await generateHrGuidedPayrollBrief(
      hrGuidedPayrollAi(
        { hrGuidedPayrollBrief: leakReader.hrGuidedPayrollBrief.bind(leakReader) },
        new DraftBudget(),
      ),
      o.briefPorts(o.owner, async () => false),
      rt,
      o.orgId,
      asMfa(o.owner),
      { runId: syncSep.runId, lang: 'en' },
      testMeter,
    );
    expect(leakBrief.ai).toEqual({ ok: false, reason: 'refused' });
    expect(leakBrief.checks).toHaveLength(4);

    // 6. Verify WORM `audit_event` for `hr.payroll.guided.brief_audit` stores ZERO employee names or salary amounts.
    const auditRows = await adminPool.query<{ detail: unknown }>(
      `SELECT detail FROM ludy_kernel.audit_event
        WHERE org_id = $1 AND command = 'hr.payroll.guided.brief_audit'`,
      [o.orgId],
    );
    expect(auditRows.rows.length).toBeGreaterThanOrEqual(4);
    const auditJson = JSON.stringify(auditRows.rows);
    expect(auditJson).not.toContain('Tran Minh Khang');
    expect(auditJson).not.toContain('Pham Thi Missing');
    expect(auditJson).not.toContain('24300000');
    expect(auditJson).not.toContain('18000000');

    // 7. Vy Watch #1 (`hr-guided-payroll-ready-to-review`) fires on draft run with blockers/outliers,
    //    carries ZERO names/amounts/PII, deep-links step=2, and is hidden from member & viewer.
    const todayDraft = await o.query<TodayItem[]>(o.owner, 'hr.today', {});
    const readyWatch = todayDraft.find((i) => i.id === 'hr-guided-payroll-ready-to-review');
    expect(readyWatch).toBeDefined();
    expect(readyWatch!.href).toBe(`/hr/payroll?mode=guided&step=2&runId=${syncSep.runId}`);
    expect(readyWatch!.title).toMatchObject({
      key: 'hr.guidedPayrollReadyToReview',
      params: { month: '2026-09' },
    });
    expect(readyWatch!.amount).toBeUndefined();
    const readyWatchJson = JSON.stringify(readyWatch);
    expect(readyWatchJson).not.toContain('Tran Minh Khang');
    expect(readyWatchJson).not.toContain('Pham Thi Missing');
    expect(readyWatchJson).not.toContain('24300000');
    expect(readyWatchJson).not.toContain(RAW_CCCD_VN);

    const memberToday = await o.query<TodayItem[]>(o.member, 'hr.today', {});
    const viewerToday = await o.query<TodayItem[]>(o.viewer, 'hr.today', {});
    expect(memberToday.some((i) => i.id.startsWith('hr-guided-payroll-'))).toBe(false);
    expect(viewerToday.some((i) => i.id.startsWith('hr-guided-payroll-'))).toBe(false);

    // 8. Approve 2026-09 run: Watch #1 clears automatically and Watch #2 (`hr-guided-payroll-payslips-unpublished`) fires!
    const sepSheet = await o.query<HrRunSheet>(o.owner, 'hr.payroll.run.sheet', {
      runId: syncSep.runId,
    });
    await o.exec<HrRunWritten>(o.owner, 'hr.payroll.run.approve', {
      runId: syncSep.runId,
      fingerprint: sepSheet.fingerprint,
      acceptFlags: true,
    });

    const todayApproved = await o.query<TodayItem[]>(o.owner, 'hr.today', {});
    expect(todayApproved.find((i) => i.id === 'hr-guided-payroll-ready-to-review')).toBeUndefined();
    const unpubWatch = todayApproved.find((i) => i.id === 'hr-guided-payroll-payslips-unpublished');
    expect(unpubWatch).toBeDefined();
    expect(unpubWatch!.href).toBe(`/hr/payroll?mode=guided&step=3&runId=${syncSep.runId}`);
    expect(unpubWatch!.count).toBe(2);
    expect(unpubWatch!.title).toMatchObject({
      key: 'hr.guidedPayrollPayslipsUnpublished',
      params: { count: 2, month: '2026-09' },
    });
    expect(unpubWatch!.amount).toBeUndefined();
    expect(JSON.stringify(unpubWatch)).not.toContain('Tran Minh Khang');
    expect(JSON.stringify(unpubWatch)).not.toContain('24300000');

    // 9. Publish payslips: Watch #2 clears automatically!
    await o.exec<HrPayrollGuidedPublishPayslipsResult>(
      o.owner,
      'hr.payroll.guided.publish_payslips',
      { runId: syncSep.runId, publishReceipts: true, sendEmails: false, notifyChat: false },
    );
    const todayPublished = await o.query<TodayItem[]>(o.owner, 'hr.today', {});
    expect(
      todayPublished.find((i) => i.id === 'hr-guided-payroll-payslips-unpublished'),
    ).toBeUndefined();
  });

  it('Global Mode (`global`, USD): zero VN BHXH/Mau 08 leak, content-free Vy watches, plus RBAC and cross-org / le_scope isolation', async () => {
    const g = await setupOrg('global-s42s2', {
      countryCode: 'US',
      localizationPack: 'global',
      baseCurrency: 'USD',
    });

    const empGlobal = await g.exec<HrWritten>(g.owner, 'hr.payroll.employee.add', {
      legalEntityId: g.legalEntityId,
      displayName: 'Alex Global S42S2',
      birthDate: '1992-03-15',
      phone: '+14155550199',
      address: '100 Market St, SF',
      emergencyContact: 'Jamie Global - +14155550100',
      identityNumber: RAW_CCCD_GLOBAL,
      taxCode: RAW_TAX_GLOBAL,
      bankCode: 'CHASEUS33',
      accountNumber: RAW_BANK_GLOBAL,
      employment: {
        effectiveFrom: '2026-01-01',
        contractType: 'indefinite',
        baseWage: '6000.00',
        region: 'I',
      },
    });
    // Missing bank payout employee to trigger Global onboarding blocker (without any BHXH mention).
    await g.exec<HrWritten>(g.owner, 'hr.payroll.employee.add', {
      legalEntityId: g.legalEntityId,
      displayName: 'Sam Missing Payout S42S2',
      identityNumber: 'US9900420002',
      taxCode: '8099420002',
      employment: {
        effectiveFrom: '2026-01-01',
        contractType: 'indefinite',
        baseWage: '5000.00',
        region: 'I',
      },
    });

    const syncGlobal = await g.exec<HrPayrollGuidedSyncAllResult>(
      g.owner,
      'hr.payroll.guided.sync_all',
      { month: '2026-09', legalEntityId: g.legalEntityId, openIfMissing: true },
    );

    const globalBrief = await generateHrGuidedPayrollBrief(
      hrGuidedPayrollAi(null, new DraftBudget()),
      g.briefPorts(g.owner),
      rt,
      g.orgId,
      asMfa(g.owner),
      { runId: syncGlobal.runId, lang: 'en' },
    );
    expect(globalBrief.localizationPack).toBe('global');
    expect(globalBrief.currency).toBe('USD');
    expect(globalBrief.checks).toHaveLength(4);
    expect(globalBrief.checks.every((c) => c.llmCost === 0)).toBe(true);
    expect(JSON.stringify(globalBrief)).not.toMatch(/BHXH|BHYT|BHTN|Mau 08|Mẫu 08/iu);
    expect(JSON.stringify(globalBrief)).not.toContain('Alex Global S42S2');
    expect(JSON.stringify(globalBrief)).not.toContain('Sam Missing Payout S42S2');
    expect(JSON.stringify(globalBrief)).not.toContain(RAW_BANK_GLOBAL);

    // Content-free Vy watch on Global draft run.
    const globalToday = await g.query<TodayItem[]>(g.owner, 'hr.today', {});
    const globalReady = globalToday.find((i) => i.id === 'hr-guided-payroll-ready-to-review');
    expect(globalReady).toBeDefined();
    expect(globalReady!.href).toBe(`/hr/payroll?mode=guided&step=2&runId=${syncGlobal.runId}`);
    expect(JSON.stringify(globalReady)).not.toContain('Sam Missing Payout');
    expect(JSON.stringify(globalReady)).not.toContain('6000');

    // RBAC: member & viewer refused 403 on brief_read, ai_status, brief_audit.
    for (const denied of [g.member, g.viewer]) {
      await expect(
        g.query(denied, 'hr.payroll.guided.brief_read', { runId: syncGlobal.runId }),
      ).rejects.toMatchObject({ status: 403 });
      await expect(
        g.query(denied, 'hr.payroll.guided.ai_status', {}),
      ).rejects.toMatchObject({ status: 403 });
      await expect(
        g.exec(denied, 'hr.payroll.guided.brief_audit', {
          runId: syncGlobal.runId,
          month: '2026-09',
          currency: 'USD',
          lang: 'en',
          aiOk: false,
          aiOutcome: 'off',
          checkCount: 4,
          flaggedCheckCount: 1,
        }),
      ).rejects.toMatchObject({ status: 403 });
    }

    // Narrow legal-entity `le_scope` isolation: admin scoped only to a second entity cannot read/audit
    // Entity 1's run and does NOT see Entity 1's guided payroll watches in `hr.today`.
    const branch = await g.exec<{ id: string }>(g.owner, 'kernel.legal_entity.create', {
      name: 'Second Branch US LLC',
      kind: 'branch',
      taxCode: null,
      parentId: g.legalEntityId,
    });

    const adminDb = createDb(adminPool);
    await adminDb.transaction().execute(async (trx) => {
      await sql`SELECT ludy_kernel.ctx_write(jsonb_build_object(
        'v', 1, 'org', ${g.orgId}::uuid, 'actor', 'user', 'user', ${g.admin}::uuid,
        'role', 'admin', 'le_scope', jsonb_build_array(${branch.id}::text), 'flags', '[]'::jsonb
      ))`.execute(trx);
      await sql`SET LOCAL ROLE ludy_tenant`.execute(trx);

      const scopedCtx = {
        trx,
        orgId: g.orgId,
        actor: asMfa(g.admin),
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

      // Under ludy_tenant RLS, out-of-scope payroll_run is hidden by le_scope policy -> 404 HR_RUN_NOT_FOUND.
      await expect(
        payrollGuidedBriefRead.handler(
          scopedCtx as unknown as Parameters<typeof payrollGuidedBriefRead.handler>[0],
          { runId: syncGlobal.runId },
        ),
      ).rejects.toMatchObject({ code: 'HR_RUN_NOT_FOUND', status: 404 });

      // Passing the out-of-scope legalEntityId directly is rejected 403 by assertLegalEntityAllowed.
      await expect(
        payrollGuidedBriefRead.handler(
          scopedCtx as unknown as Parameters<typeof payrollGuidedBriefRead.handler>[0],
          { month: '2026-09', legalEntityId: g.legalEntityId },
        ),
      ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

      await expect(
        payrollGuidedBriefAudit.handler(
          scopedCtx as unknown as Parameters<typeof payrollGuidedBriefAudit.handler>[0],
          {
            runId: syncGlobal.runId,
            month: '2026-09',
            currency: 'USD',
            lang: 'en',
            aiOk: false,
            aiOutcome: 'off',
            checkCount: 4,
            flaggedCheckCount: 1,
          },
        ),
      ).rejects.toMatchObject({ code: 'HR_RUN_NOT_FOUND', status: 404 });

      const scopedAdminToday = await hrToday.handler(
        scopedCtx as unknown as Parameters<typeof hrToday.handler>[0],
        {},
      );
      expect(scopedAdminToday.some((i) => i.id.startsWith('hr-guided-payroll-'))).toBe(false);
    });

    // Cross-org isolation: another org cannot read or audit Global org's runId.
    const other = await setupOrg('other-s42s2');
    await expect(
      other.query(other.owner, 'hr.payroll.guided.brief_read', { runId: syncGlobal.runId }),
    ).rejects.toMatchObject({ status: 404 });
    await expect(
      other.exec(other.owner, 'hr.payroll.guided.brief_audit', {
        runId: syncGlobal.runId,
        month: '2026-09',
        currency: 'USD',
        lang: 'en',
        aiOk: false,
        aiOutcome: 'off',
        checkCount: 4,
        flaggedCheckCount: 1,
      }),
    ).rejects.toMatchObject({ status: 404 });

    expect(empGlobal.employeeId).toBeTruthy();
  });

  it('re-throws auth/not-found errors from audit write, logs only orgId/runId on non-auth audit errors, uses lightweight hr.today watch loader, and counts refused lines once (#12461)', async () => {
    const o = await setupOrg('s42-12461');

    // Complete employee with normal wage
    const empNormal = await o.exec<HrWritten>(o.owner, 'hr.payroll.employee.add', {
      legalEntityId: o.legalEntityId,
      displayName: 'Le Thi Normal 12461',
      birthDate: '1993-04-12',
      phone: '0909123456',
      address: '10 Le Loi, Q1, HCMC',
      emergencyContact: 'Le Van Cha - 0900000222',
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

    // Complete employee with zero-PIT wage (< 15.5M VN personal deduction) for 0->1->0 dependent & isForeign parity.
    const empLowWage = await o.exec<HrWritten>(o.owner, 'hr.payroll.employee.add', {
      legalEntityId: o.legalEntityId,
      displayName: 'Nguyen Thi LowWage 12461',
      birthDate: '1996-03-10',
      phone: '0909123456',
      address: '15 Le Loi, Q1, HCMC',
      emergencyContact: 'Nguyen Van Me - 0900000222',
      identityNumber: '079095000003',
      taxCode: RAW_TAX_VN,
      insuranceNumber: '7920100003',
      bankCode: 'VCB',
      accountNumber: '19038888000003',
      employment: {
        effectiveFrom: '2026-01-01',
        contractType: 'indefinite',
        baseWage: '10000000',
        region: 'I',
      },
    });

    // Fixed-term employee without `termMonths` -> produces a genuine refused line with `refused` + `fixed_term_months_missing`.
    const empRefused = await o.exec<HrWritten>(o.owner, 'hr.payroll.employee.add', {
      legalEntityId: o.legalEntityId,
      displayName: 'Tran Van Refused 12461',
      birthDate: '1995-07-20',
      phone: '0909123456',
      address: '20 Le Loi, Q1, HCMC',
      emergencyContact: 'Tran Van Bo - 0900000333',
      identityNumber: '079095000002',
      taxCode: RAW_TAX_VN,
      insuranceNumber: '7920100002',
      bankCode: 'VCB',
      accountNumber: '19038888000002',
      employment: {
        effectiveFrom: '2026-01-01',
        contractType: 'fixed_term',
        baseWage: '12000000',
        region: 'I',
      },
    });

    if (!empNormal.employeeId || !empLowWage.employeeId || !empRefused.employeeId) {
      throw new Error('Expected employeeId for all test employees');
    }
    const normalEmployeeId = empNormal.employeeId;
    const lowWageEmployeeId = empLowWage.employeeId;
    const refusedEmployeeId = empRefused.employeeId;

    const syncRes = await o.exec<HrPayrollGuidedSyncAllResult>(
      o.owner,
      'hr.payroll.guided.sync_all',
      { month: '2026-10', legalEntityId: o.legalEntityId, openIfMissing: true },
    );

    // 1. Mid-call authorization/authentication/not-found errors from `ports.record` MUST be re-thrown (never return `finalResult`).
    const basePorts = o.briefPorts(o.owner);
    for (const authErr of [
      new DomainError('FORBIDDEN', 403, 'Pháp nhân nằm ngoài phạm vi quản lý của bạn'),
      new DomainError('UNAUTHORIZED', 401, 'Phiên đăng nhập đã hết hạn'),
      new DomainError('HR_RUN_NOT_FOUND', 404, 'Không tìm thấy bảng lương'),
    ]) {
      await expect(
        generateHrGuidedPayrollBrief(
          hrGuidedPayrollAi(null, new DraftBudget()),
          {
            ...basePorts,
            record: async () => {
              throw authErr;
            },
          },
          rt,
          o.orgId,
          asMfa(o.owner),
          { runId: syncRes.runId, lang: 'vi' },
        ),
      ).rejects.toMatchObject({ code: authErr.code, status: authErr.status });
    }

    // Real PG17 mid-call `le_scope` revocation: `ports.read` runs with full access, then `ports.record` executes under
    // narrowed `le_scope` (second branch only) -> rejects with 404 HR_RUN_NOT_FOUND instead of returning payroll totals.
    const secondBranch = await o.exec<{ id: string }>(o.owner, 'kernel.legal_entity.create', {
      name: 'Branch Two 12461',
      kind: 'branch',
      taxCode: null,
      parentId: o.legalEntityId,
    });
    const adminDb = createDb(adminPool);
    await expect(
      generateHrGuidedPayrollBrief(
        hrGuidedPayrollAi(null, new DraftBudget()),
        {
          ...basePorts,
          record: async (auditInput) =>
            adminDb.transaction().execute(async (trx) => {
              await sql`SELECT ludy_kernel.ctx_write(jsonb_build_object(
                'v', 1, 'org', ${o.orgId}::uuid, 'actor', 'user', 'user', ${o.admin}::uuid,
                'role', 'admin', 'le_scope', jsonb_build_array(${secondBranch.id}::text), 'flags', '[]'::jsonb
              ))`.execute(trx);
              await sql`SET LOCAL ROLE ludy_tenant`.execute(trx);
              const revokedCtx = {
                trx,
                orgId: o.orgId,
                actor: asMfa(o.admin),
                role: 'admin' as const,
                audit: () => undefined,
              };
              return payrollGuidedBriefAudit.handler(
                revokedCtx as unknown as Parameters<typeof payrollGuidedBriefAudit.handler>[0],
                auditInput,
              );
            }),
        },
        rt,
        o.orgId,
        asMfa(o.admin),
        { runId: syncRes.runId, lang: 'vi' },
      ),
    ).rejects.toMatchObject({ code: 'HR_RUN_NOT_FOUND', status: 404 });

    // 2. Non-auth unexpected audit error degrades gracefully and logs ONLY `orgId` and `runId` (zero payroll amounts or PII).
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    let degradedBrief: Awaited<ReturnType<typeof generateHrGuidedPayrollBrief>>;
    try {
      degradedBrief = await generateHrGuidedPayrollBrief(
        hrGuidedPayrollAi(null, new DraftBudget()),
        {
          ...basePorts,
          record: async () => {
            throw new Error('transient db write error: 18000000 Le Thi Normal 12461');
          },
        },
        rt,
        o.orgId,
        asMfa(o.owner),
        { runId: syncRes.runId, lang: 'en' },
      );
      expect(degradedBrief.runId).toBe(syncRes.runId);
      expect(degradedBrief.ai).toEqual({ ok: false, reason: 'off' });
      expect(errorSpy).toHaveBeenCalledTimes(1);
      const [logPrefix, logPayload] = errorSpy.mock.calls[0]!;
      expect(logPrefix).toBe('[hr-guided-payroll-ai] audit write failed');
      expect(logPayload).toEqual({ orgId: o.orgId, runId: syncRes.runId });
      expect(JSON.stringify(errorSpy.mock.calls[0])).not.toContain('18000000');
      expect(JSON.stringify(errorSpy.mock.calls[0])).not.toContain('Le Thi Normal');
    } finally {
      errorSpy.mockRestore();
    }

    // 3. Refused employee is counted ONCE (not twice) across backend `hr.payroll.guided.state`,
    //    coworker `generateHrGuidedPayrollBrief`, and direct `evaluateGuidedPayrollChecks`.
    const guidedState = await o.query<HrPayrollGuidedStateResult>(
      o.owner,
      'hr.payroll.guided.state',
      { runId: syncRes.runId },
    );
    expect(guidedState.finalize.refusedCount).toBe(1);
    const stateCompliance = guidedState.variance.checks.find(
      (c) => c.code === 'guided_compliance_blockers',
    )!;
    const briefCompliance = degradedBrief.checks.find(
      (c) => c.code === 'guided_compliance_blockers',
    )!;
    expect(stateCompliance.severity).toBe('block');
    expect(stateCompliance.count).toBe(1);
    expect(stateCompliance.aliases).toHaveLength(1);
    expect(briefCompliance.severity).toBe('block');
    expect(briefCompliance.count).toBe(1);
    expect(briefCompliance.aliases).toEqual(stateCompliance.aliases);

    // Direct backend evaluator check: even if a refused employee ID is also passed in `complianceFlaggedEmployeeIds`,
    // it is counted once, not twice.
    const directChecks = evaluateGuidedPayrollChecks({
      localizationPack: 'vn',
      currency: 'VND',
      runStatus: 'draft',
      timesheetStatus: 'locked',
      leavePending: 0,
      overtimePending: 0,
      stage6bPendingSync: 0,
      unsyncedCommissions: 0,
      staleCount: 0,
      onboardingBlockersTotal: 0,
      onboardingBlockerEmployeeIds: [],
      varianceOutlierEmployeeIds: [refusedEmployeeId],
      refusedCount: 1,
      refusedEmployeeIds: [refusedEmployeeId],
      blockingRulesCount: 0,
      complianceFlaggedEmployeeIds: [refusedEmployeeId],
      vnStatutoryLeakEmployeeIds: [],
      aliasByEmployeeId: new Map([[refusedEmployeeId, 'E1']]),
    });
    expect(directChecks.find((c) => c.code === 'guided_compliance_blockers')).toMatchObject({
      severity: 'block',
      count: 1,
      aliases: ['E1'],
    });

    // 4. Lightweight `loadGuidedPayrollTodayWatchSignals` / `hr.today`:
    //    matches exact 4-check count & blocking severity WITHOUT touching payslip delivery, finance settlement,
    //    dependents, global deduction rules, or department tables.
    const expectedTotalCount = guidedState.variance.checks.reduce((sum, c) => sum + c.count, 0);
    const expectedHasBlocking = guidedState.variance.checks.some((c) => c.severity === 'block');
    const queriedTables: string[] = [];
    const crossModuleQueries: string[] = [];

    const watchSignals = await adminDb.transaction().execute(async (trx) => {
      await sql`SELECT ludy_kernel.ctx_write(jsonb_build_object(
        'v', 1, 'org', ${o.orgId}::uuid, 'actor', 'user', 'user', ${o.owner}::uuid,
        'role', 'owner', 'le_scope', jsonb_build_array('*'), 'flags', '[]'::jsonb
      ))`.execute(trx);
      await sql`SET LOCAL ROLE ludy_tenant`.execute(trx);

      const trackedTrx = new Proxy(trx, {
        get(target, prop) {
          if (prop === 'selectFrom') {
            return (table: unknown) => {
              if (typeof table === 'string') {
                queriedTables.push(table.split(/\s+/)[0]!);
              }
              return target.selectFrom(table as Parameters<typeof target.selectFrom>[0]);
            };
          }
          const value = Reflect.get(target, prop, target);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
      const watchCtx = {
        trx: trackedTrx,
        orgId: o.orgId,
        actor: asMfa(o.owner),
        role: 'owner' as const,
        installed: () => true,
        query: async (name: string) => {
          crossModuleQueries.push(name);
          return { status: 'not_installed' as const, module: 'finance' };
        },
      };
      return loadGuidedPayrollTodayWatchSignals(
        watchCtx as unknown as Parameters<typeof loadGuidedPayrollTodayWatchSignals>[0],
      );
    });

    expect(watchSignals.readyToReview).toEqual({
      runId: syncRes.runId,
      month: '2026-10',
      count: expectedTotalCount,
      hasBlocking: expectedHasBlocking,
    });
    expect(crossModuleQueries).toEqual([]);
    expect(queriedTables).not.toContain('ludy_hr.payslip_email_delivery');
    expect(queriedTables).not.toContain('ludy_hr.chat_delivery');
    expect(queriedTables).not.toContain('ludy_hr.payslip_receipt');
    expect(queriedTables).not.toContain('ludy_hr.global_deduction_rule');
    expect(queriedTables).not.toContain('ludy_hr.department');
    expect(queriedTables).not.toContain('ludy_hr.recurring_allowance');

    // Confirm `hr.today` watch reflects the exact same count & blocking severity.
    const todayItems = await o.query<TodayItem[]>(o.owner, 'hr.today', {});
    const readyWatch = todayItems.find((i) => i.id === 'hr-guided-payroll-ready-to-review');
    expect(readyWatch).toBeDefined();
    expect(readyWatch!.count).toBe(expectedTotalCount);
    expect(readyWatch!.severity).toBe('block');

    // 5. Non-structural staleness parity:
    //    (a) adding a dependent after `sync_all` on both a PIT-taxable employee (18M) and a zero-PIT employee (10M, 0->1),
    //    (b) ending that dependent after recalculation (1->0 on zero-PIT employee), and
    //    (c) flipping `isForeign` in place via `hr.payroll.employee.edit`
    //    all mark lines stale in `hr.today` with exact parity to `hr.payroll.guided.state`.
    await o.exec(o.owner, 'hr.payroll.dependent.add', {
      employeeId: normalEmployeeId,
      displayName: 'Le Be Phu Thuoc 12461',
      relation: 'child',
      registeredOn: '2026-01-01',
    });
    const lowWageDep = await o.exec<HrWritten>(o.owner, 'hr.payroll.dependent.add', {
      employeeId: lowWageEmployeeId,
      displayName: 'Nguyen Be ZeroPit 12461',
      relation: 'child',
      registeredOn: '2026-01-01',
    });
    if (!lowWageDep.dependentId) throw new Error('Expected dependentId for lowWageDep');

    const stateAfterDep = await o.query<HrPayrollGuidedStateResult>(
      o.owner,
      'hr.payroll.guided.state',
      { runId: syncRes.runId },
    );
    expect(stateAfterDep.finalize.staleCount).toBe(2);
    const expectedCountAfterDep = stateAfterDep.variance.checks.reduce(
      (sum, c) => sum + c.count,
      0,
    );
    const todayAfterDep = await o.query<TodayItem[]>(o.owner, 'hr.today', {});
    const watchAfterDep = todayAfterDep.find((i) => i.id === 'hr-guided-payroll-ready-to-review');
    expect(watchAfterDep?.count).toBe(expectedCountAfterDep);
    expect(watchAfterDep?.severity).toBe('block');

    // Recalculate so both lines store the added dependents, then end the zero-PIT dependent (1->0)
    // and flip `isForeign` on `normalEmployeeId` -> both must become stale again in `hr.today`.
    await o.exec(o.owner, 'hr.payroll.run.recalculate', { runId: syncRes.runId });
    await o.exec(o.owner, 'hr.payroll.dependent.end', {
      dependentId: lowWageDep.dependentId,
      endedOn: '2026-09-30',
    });
    await o.exec(o.owner, 'hr.payroll.employee.edit', {
      employeeId: normalEmployeeId,
      isForeign: true,
    });
    const stateAfterEndAndForeign = await o.query<HrPayrollGuidedStateResult>(
      o.owner,
      'hr.payroll.guided.state',
      { runId: syncRes.runId },
    );
    expect(stateAfterEndAndForeign.finalize.staleCount).toBe(2);
    const expectedCountAfterEndAndForeign = stateAfterEndAndForeign.variance.checks.reduce(
      (sum, c) => sum + c.count,
      0,
    );
    const todayAfterEndAndForeign = await o.query<TodayItem[]>(o.owner, 'hr.today', {});
    const watchAfterEndAndForeign = todayAfterEndAndForeign.find(
      (i) => i.id === 'hr-guided-payroll-ready-to-review',
    );
    expect(watchAfterEndAndForeign?.count).toBe(expectedCountAfterEndAndForeign);
    expect(watchAfterEndAndForeign?.severity).toBe('block');

    // 6. VN attendance-pay parity: creating an active attendance bonus policy + log surfaces exact
    //    `unsyncedAttendancePayCount`, and archiving the policy after syncing (even with logs cleared)
    //    still triggers the bonus reset watch via `attendanceBonusFromPolicy === true`.
    const bonusPolicy = await o.exec<{ policyId: string; active: boolean }>(
      o.owner,
      'hr.payroll.attendance_bonus_policy.create',
      {
        legalEntityId: o.legalEntityId,
        name: 'Chuyen can 12461',
        bonusAmount: '500000',
        maxLateCount: 5,
        maxEarlyLeaveCount: 5,
        maxUnpaidLeaveDays: '31',
        minWorkedDays: '1',
        allowMissingCheckout: false,
        effectiveFrom: '2026-01-01',
      },
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.attendance_log
         (org_id, legal_entity_id, employee_id, work_date, checked_in_at, checked_out_at, check_in_method, worked_minutes, status)
       VALUES ($1, $2, $3, '2026-10-05', '2026-10-05T01:00:00Z', '2026-10-05T10:00:00Z', 'web', 480, 'present')`,
      [o.orgId, o.legalEntityId, normalEmployeeId],
    );
    const [stateAfterAtt, briefAfterAtt] = await Promise.all([
      o.query<HrPayrollGuidedStateResult>(o.owner, 'hr.payroll.guided.state', {
        runId: syncRes.runId,
      }),
      o.query<HrGuidedPayrollBriefSourceData>(o.owner, 'hr.payroll.guided.brief_read', {
        runId: syncRes.runId,
      }),
    ]);
    expect(briefAfterAtt.source.unsyncedAttendancePayCount).toBeGreaterThan(0);
    const expectedCountAfterAtt = stateAfterAtt.variance.checks.reduce(
      (sum, c) => sum + c.count,
      0,
    );
    const todayAfterAtt = await o.query<TodayItem[]>(o.owner, 'hr.today', {});
    const watchAfterAtt = todayAfterAtt.find((i) => i.id === 'hr-guided-payroll-ready-to-review');
    expect(watchAfterAtt?.count).toBe(expectedCountAfterAtt);
    expect(watchAfterAtt?.severity).toBe('block');

    // Sync attendance pay, archive policy, and delete attendance logs -> `attendanceBonusFromPolicy === true`
    // must still trigger `countUnsyncedAttendancePayLinesCore` in `hr.today`.
    await o.exec(o.owner, 'hr.payroll.run.sync_attendance_pay', { runId: syncRes.runId });
    await o.exec(o.owner, 'hr.payroll.attendance_bonus_policy.archive', {
      policyId: bonusPolicy.policyId,
    });
    await adminPool.query(
      `DELETE FROM ludy_hr.attendance_log WHERE org_id = $1 AND legal_entity_id = $2`,
      [o.orgId, o.legalEntityId],
    );
    const [stateAfterArchive, briefAfterArchive] = await Promise.all([
      o.query<HrPayrollGuidedStateResult>(o.owner, 'hr.payroll.guided.state', {
        runId: syncRes.runId,
      }),
      o.query<HrGuidedPayrollBriefSourceData>(o.owner, 'hr.payroll.guided.brief_read', {
        runId: syncRes.runId,
      }),
    ]);
    expect(briefAfterArchive.source.unsyncedAttendancePayCount).toBeGreaterThan(0);
    const expectedCountAfterArchive = stateAfterArchive.variance.checks.reduce(
      (sum, c) => sum + c.count,
      0,
    );
    const todayAfterArchive = await o.query<TodayItem[]>(o.owner, 'hr.today', {});
    const watchAfterArchive = todayAfterArchive.find(
      (i) => i.id === 'hr-guided-payroll-ready-to-review',
    );
    expect(watchAfterArchive?.count).toBe(expectedCountAfterArchive);
    expect(watchAfterArchive?.severity).toBe('block');
  });
});
