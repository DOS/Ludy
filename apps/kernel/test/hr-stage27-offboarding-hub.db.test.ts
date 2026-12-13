// SPDX-License-Identifier: AGPL-3.0-only
// Stage 27 S27-1 PostgreSQL 17 DB integration tests (#8650):
// 1-Click Offboarding Settlement Hub (`hr.offboarding.settlement_hub`), settlement math
// (final payroll net, unused leave payout, severance, open advance clawback), cross-module
// blockers, 03/TNCN + D02-LT readiness, RBAC/org/le_scope isolation, and zero-PII metered Ly AI.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { sql } from 'kysely';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { metered } from '@ludy/agent';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type {
  HrOffboardingBootstrapResult,
  HrOffboardingExplainBlockersResult,
  HrOffboardingSettlementHubResult,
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
} from '@ludy/kernel-runtime';
import { PAYROLL_RULES, money } from '@ludy/l10n-vn';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import { hrCommands, hrQueries, offboardingSettlementHubQuery } from '@ludy/mod-hr';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import {
  explainHrOffboardingBlockersWithLy,
  hrOffboardingBlockerAi,
  type HrOffboardingBlockerAiPorts,
} from '../src/hr-offboarding-blocker-ai.ts';
import { createSessionStatusSource } from '../src/sessions.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const restoreRules = () => {
  for (const row of PAYROLL_RULES) {
    (row as { status: string }).status = 'commentary';
  }
};

suite('HR Stage 27 S27-1 1-Click Offboarding Settlement Hub & Ly blocker explainer (#8650)', () => {
  const dbName = `ludy_test_hr27a_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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
    sessionId: randomUUID(),
    mfaAt: Math.floor(Date.now() / 1000),
  });

  afterEach(() => {
    restoreRules();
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
      commands: [...kernelCommands, ...hrCommands, ...financeCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...hrQueries, ...financeQueries],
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
        issuer: 'hr27a',
        subject: `${role}-${tag}`,
        email: `${role}-${tag}@hr27a.test`,
        name,
      });

    const owner = await person('owner', 'Chủ Doanh Nghiệp 27A');
    const admin = await person('admin', 'Quản Trị Nhân Sự 27A');
    const member = await person('member', 'Nhân Viên 27A');
    const viewer = await person('viewer', 'Người Xem 27A');

    const { orgId } = await createOrg(rt, asUser(owner), `Cty S27A Bi Mat ${tag}`);
    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'admin'),
              ($1, $3, 'member'),
              ($1, $4, 'viewer')`,
      [orgId, admin, member, viewer],
    );

    const exec = <T>(
      userId: string,
      command: string,
      input: unknown,
      actor: ReturnType<typeof asUser> | ReturnType<typeof asMfa> = asUser(userId),
    ) => rt.execute<T>(command, input, { actor, orgId, idempotencyKey: randomUUID() });

    const query = <T>(userId: string, q: string, input: unknown) =>
      rt.query<T>(q, input, { actor: asUser(userId), orgId });

    return { orgId, owner, admin, member, viewer, exec, query };
  }

  it('aggregates departing settlements, blockers, 03/TNCN & D02-LT readiness, enforces RBAC/le_scope, and runs zero-PII Ly AI', async () => {
    const o = await setupOrg();
    const otherOrg = await setupOrg();

    // Empty month works gracefully
    const emptyHub = await o.query<HrOffboardingSettlementHubResult>(
      o.admin,
      'hr.offboarding.settlement_hub',
      { month: '2026-01' },
    );
    expect(emptyHub.totals.employeeCount).toBe(0);
    expect(emptyHub.employees).toEqual([]);

    // Employee 1: leaving in 2026-03 with MST/CCCD + BHXH number + approved run & 03/TNCN issued
    // Synthetic non-MST-valid numbers for mst-fixture-guard safety.
    const emp1 = await o.exec<HrWritten>(o.owner, 'hr.payroll.employee.add', {
      displayName: 'Nguyễn Văn Bí Mật 27A',
      identityNumber: '079091000888',
      taxCode: '8123456999',
      insuranceNumber: '8899001122',
      accountNumber: '19008888777766',
      bankCode: 'VCB',
      employment: {
        effectiveFrom: '2025-01-01',
        contractType: 'indefinite',
        region: 'I',
        baseWage: '20000000',
        payFunction: 'admin',
      },
    });
    const emp1Id = emp1.employeeId!;

    // Employee 2: active offboarding checklist with missing MST & BHXH + unreturned asset + open advance
    const emp2 = await o.exec<HrWritten>(o.owner, 'hr.payroll.employee.add', {
      displayName: 'Trần Thị Bàn Giao 27A',
      employment: {
        effectiveFrom: '2026-01-01',
        contractType: 'fixed_term',
        termMonths: 12,
        region: 'I',
        baseWage: '13000000',
        payFunction: 'sales',
      },
    });
    const emp2Id = emp2.employeeId!;

    // Mark emp1 ended on 2026-03-25 and approve 2026-02 + 2026-03 payroll runs
    await o.exec(o.owner, 'hr.payroll.employee.end', {
      employeeId: emp1Id,
      endedOn: '2026-03-25',
    });

    for (const row of PAYROLL_RULES) (row as { status: string }).status = 'confirmed';
    const febRun = await o.exec<HrRunWritten>(o.owner, 'hr.payroll.run.open', { month: '2026-02' });
    const febSheet = await o.query<HrRunSheet>(o.owner, 'hr.payroll.run.sheet', {
      runId: febRun.runId,
    });
    await o.exec(
      o.owner,
      'hr.payroll.run.approve',
      { runId: febRun.runId, fingerprint: febSheet.fingerprint, acceptFlags: true },
      asMfa(o.owner),
    );

    const marRun = await o.exec<HrRunWritten>(o.owner, 'hr.payroll.run.open', { month: '2026-03' });
    const marSheet = await o.query<HrRunSheet>(o.owner, 'hr.payroll.run.sheet', {
      runId: marRun.runId,
    });
    await o.exec(
      o.owner,
      'hr.payroll.run.approve',
      { runId: marRun.runId, fingerprint: marSheet.fingerprint, acceptFlags: true },
      asMfa(o.owner),
    );
    restoreRules();

    // Mark 03/TNCN issued for emp1 in 2026
    await adminPool.query(
      `INSERT INTO ludy_hr.pit_finalization_item (
        org_id, id, legal_entity_id, tax_year, employee_id,
        eligibility_status, continuous_12m, single_income_attested,
        authorization_status, certificate_03_issued
      ) VALUES ($1, $2, $3, 2026, $4, 'ineligible_ended', false, false, 'not_applicable', true)`,
      [o.orgId, randomUUID(), emptyHub.legalEntityId, emp1Id],
    );

    // Bootstrap offboarding tasks & assign asset + salary advance on emp2
    await o.exec<HrOffboardingBootstrapResult>(o.admin, 'hr.offboarding.bootstrap', {
      employeeId: emp2Id,
    });
    await o.exec(o.admin, 'hr.assets.assign', {
      employeeId: emp2Id,
      assetCode: 'LAP-27A',
      assetName: 'Laptop Dell 27A',
      handedOverOn: '2026-01-05',
    });
    await adminPool.query(
      `INSERT INTO ludy_hr.salary_advance_request (
        org_id, id, legal_entity_id, employee_id, month, amount, reason, status
      ) VALUES ($1, $2, $3, $4, '2026-03', '2000000', 'Tạm ứng test 27A', 'approved')`,
      [o.orgId, randomUUID(), emptyHub.legalEntityId, emp2Id],
    );

    const hub = await o.query<HrOffboardingSettlementHubResult>(
      o.admin,
      'hr.offboarding.settlement_hub',
      { month: '2026-03' },
    );

    expect(hub.totals.employeeCount).toBe(2);
    expect(hub.totals.cert03IssuedCount).toBe(1);
    expect(hub.totals.cert03MissingTaxCodeCount).toBe(1);
    expect(hub.totals.d02ReadyCount).toBe(1);
    expect(hub.totals.d02NeedsInsuranceNoCount).toBe(1);
    expect(hub.totals.unreturnedAssetsCount).toBe(1);
    expect(hub.totals.openSalaryAdvancesCount).toBe(1);

    const row1 = hub.employees.find((e) => e.employeeId === emp1Id);
    const row2 = hub.employees.find((e) => e.employeeId === emp2Id);
    expect(row1).toBeDefined();
    expect(row2).toBeDefined();
    expect(row1?.cert03Readiness).toBe('issued');
    expect(row1?.d02DecreaseReadiness).toBe('ready');
    expect(row1?.d02DecreaseListed).toBe(true);
    expect(money(row1!.estimatedFinalPayNet).gt(0)).toBe(true);

    expect(row2?.cert03Readiness).toBe('missing_tax_code');
    expect(row2?.d02DecreaseReadiness).toBe('needs_insurance_no');
    expect(row2?.unreturnedAssetsCount).toBe(1);
    expect(row2?.pendingTasksCount).toBeGreaterThanOrEqual(1);
    expect(row2?.openAdvanceClawbackTotal).toBe('2000000');
    expect(row2?.blockers).toContain('unreturned_assets');
    expect(row2?.blockers).toContain('open_salary_advances');
    expect(row2?.blockers).toContain('missing_tax_code');
    expect(row2?.blockers).toContain('missing_insurance_no');

    // RBAC: member and viewer denied 403
    await expect(
      o.query(o.member, 'hr.offboarding.settlement_hub', { month: '2026-03' }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      o.query(o.viewer, 'hr.offboarding.settlement_hub', { month: '2026-03' }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      o.exec(o.member, 'hr.offboarding.ai_audit', {
        month: '2026-03',
        legalEntityId: hub.legalEntityId,
        outcome: 'off',
        language: 'vi',
        employeeCount: 0,
        blockedCount: 0,
        cert03MissingTaxCodeCount: 0,
        d02NeedsInsuranceNoCount: 0,
      }),
    ).rejects.toMatchObject({ status: 403 });

    // Cross-tenant isolation
    const otherHub = await otherOrg.query<HrOffboardingSettlementHubResult>(
      otherOrg.admin,
      'hr.offboarding.settlement_hub',
      { month: '2026-03' },
    );
    expect(otherHub.totals.employeeCount).toBe(0);

    // Legal-entity scope isolation
    const secondEntity = await o.exec<{ id: string }>(o.owner, 'kernel.legal_entity.create', {
      name: 'Chi nhánh 27A',
      kind: 'branch',
      taxCode: null,
      parentId: hub.legalEntityId,
    });
    const adminDb = createDb(adminPool);
    await adminDb.transaction().execute(async (trx) => {
      await sql`SELECT ludy_kernel.ctx_write(jsonb_build_object(
        'v', 1, 'org', ${o.orgId}::uuid, 'actor', 'user', 'user', ${o.admin}::uuid,
        'role', 'admin', 'le_scope', jsonb_build_array(${secondEntity.id}::text), 'flags', '[]'::jsonb
      ))`.execute(trx);
      await sql`SET LOCAL ROLE ludy_tenant`.execute(trx);
      await expect(
        offboardingSettlementHubQuery.handler(
          {
            trx,
            orgId: o.orgId,
            actor: asUser(o.admin),
            role: 'admin',
            query: async () => ({ status: 'not_installed' as const, module: 'finance' }),
            reviserOf: () => null,
            agent: null,
            memberVy: null,
            installed: () => false,
          } as unknown as Parameters<typeof offboardingSettlementHubQuery.handler>[0],
          { month: '2026-03', legalEntityId: hub.legalEntityId },
        ),
      ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    });

    // Zero-PII Ly AI orchestration: AI-off fallback + metered AI + zero-PII audit rows
    const ports: HrOffboardingBlockerAiPorts = {
      readSource: (inp) =>
        o.query<HrOffboardingSettlementHubResult>(o.admin, 'hr.offboarding.settlement_hub', inp),
      recordAudit: (inp) => o.exec(o.admin, 'hr.offboarding.ai_audit', inp),
      isAiStopped: async () => false,
    };

    const offExplain: HrOffboardingExplainBlockersResult = await explainHrOffboardingBlockersWithLy(
      hrOffboardingBlockerAi(null, new DraftBudget({ perUserPerMinute: 20 })),
      ports,
      rt,
      o.orgId,
      asUser(o.admin),
      { month: '2026-03', lang: 'vi', withAi: false },
    );
    expect(offExplain.ai).toBe('off');
    expect(offExplain.summary).toContain('2026-03');
    expect(offExplain.summary).not.toContain('Nguyễn Văn Bí Mật');

    let seenPromptPayload = '';
    const aiExplain = await explainHrOffboardingBlockersWithLy(
      hrOffboardingBlockerAi(
        {
          hrOffboardingExplain: async (promptInput) => {
            seenPromptPayload = JSON.stringify(promptInput);
            const res = await metered('hr.offboarding_blocker_explain', async () => ({
              status: 'used' as const,
              summary: `Tháng 2026-03: ${promptInput.source.blockedCount}/${promptInput.source.employeeCount} nhân sự nghỉ việc còn vướng mục chặn bàn giao.`,
              highlights: [
                `03/TNCN thiếu MST: ${promptInput.source.cert03MissingTaxCodeCount}, D02-LT thiếu số BHXH: ${promptInput.source.d02NeedsInsuranceNoCount}.`,
              ],
              nextActions: ['Hoàn tất bàn giao tài sản và bổ sung MST/BHXH trước khi chốt.'],
              deterministic: {
                summary: 'deterministic',
                highlights: [],
                nextActions: [],
                usedAi: false as const,
              },
              usedAi: true,
              ai: { ok: true, reason: 'ok' as const },
              usage: { inputTokens: 85, outputTokens: 25 },
            }));
            const { usage: _usage, ...outcome } = res;
            return outcome;
          },
        },
        new DraftBudget({ perUserPerMinute: 20 }),
      ),
      ports,
      rt,
      o.orgId,
      asUser(o.admin),
      { month: '2026-03', lang: 'vi', withAi: true },
    );
    expect(aiExplain.ai).toBe('used');
    expect(seenPromptPayload).not.toContain('Nguyễn Văn Bí Mật');
    expect(seenPromptPayload).not.toContain('Trần Thị Bàn Giao');
    expect(seenPromptPayload).not.toContain(emp1Id);
    expect(seenPromptPayload).not.toContain(emp2Id);
    expect(seenPromptPayload).not.toContain('8123456999');
    expect(seenPromptPayload).not.toContain('8899001122');

    // Audit rows contain zero PII
    const { rows: auditRows } = await adminPool.query<{ command: string; detail: unknown }>(
      `SELECT command, detail FROM ludy_kernel.audit_event
        WHERE org_id = $1 AND command IN ('hr.offboarding.ai_audit', 'hr.offboarding.settlement_hub') AND outcome = 'ok'`,
      [o.orgId],
    );
    expect(auditRows.length).toBeGreaterThanOrEqual(2);
    const auditJson = JSON.stringify(auditRows);
    expect(auditJson).not.toContain('Nguyễn Văn Bí Mật');
    expect(auditJson).not.toContain('8123456999');
    expect(auditJson).not.toContain('8899001122');
  });
});
