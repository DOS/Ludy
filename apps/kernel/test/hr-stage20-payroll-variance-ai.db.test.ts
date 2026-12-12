// SPDX-License-Identifier: AGPL-3.0-only
// Stage 20 S20-2 PostgreSQL 17 DB integration tests (#8138):
// Zero-PII Ly payroll variance digest (`hr.payroll.variance.ai_source`, `hr.payroll.variance.ai_audit`,
// and `summarizeHrPayrollVarianceWithLy`), verifying:
// - Strict zero-PII enforcement in `ai_source` (D1..Dn departments, E1..En up to 40 top movers, zero names/codes/CCCD/bank/IDs/notes)
// - Cross-tenant 404, cross-entity baseline 404, and non-admin 403 RBAC refusal
// - AI-off deterministic fallback, metered AI-on zero-PII prompt guarantee, `over_budget` degradation
// - Non-PII `ai_audit` rows (`AND outcome = 'ok'`)
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AiBudgetExhaustedError, askPayrollVarianceDigest, metered } from '@ludy/agent';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  HR_PAYROLL_VARIANCE_AI_MOVERS_MAX,
  zHrPayrollVarianceAiSource,
  type HrPayrollVarianceAiSource,
  type HrPayrollVarianceDigestResult,
  type HrRunWritten,
  type HrWritten,
} from '@ludy/kernel-contract';
import { CredentialVault, Runtime, SUBJECT_WRAP_INFO, SubjectVault, parseVaultKey } from '@ludy/kernel-runtime';
import { hrCommands, hrQueries } from '@ludy/mod-hr';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import {
  hrPayrollVarianceAi,
  summarizeHrPayrollVarianceWithLy,
  type HrPayrollVarianceAiPorts,
} from '../src/hr-payroll-variance-ai.ts';
import { createSessionStatusSource } from '../src/sessions.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('HR Stage 20 S20-2 Ly payroll variance digest AI (#8138)', () => {
  const dbName = `ludy_test_hr20b_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let appUrl = '';
  let adminPool: pg.Pool;
  let appPool: pg.Pool;
  let rt: Runtime;

  const root = parseVaultKey(randomBytes(32).toString('base64'));
  const broker = new CredentialVault([root]);
  const subjectVault = new SubjectVault(broker.deriveKeys(SUBJECT_WRAP_INFO));

  const asUser = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal1' as const,
    sessionId: randomUUID(),
  });

  async function setupOrg() {
    const tag = randomUUID().slice(0, 8);
    const db = createDb(appPool);
    const person = (role: string, name: string) =>
      upsertIdentity(db, {
        issuer: 'hr20b',
        subject: `${role}-${tag}`,
        email: `${role}-${tag}@hr20b.test`,
        name,
      });

    const owner = await person('owner', 'Chủ Doanh Nghiệp 20B');
    const admin = await person('admin', 'Quản Trị Nhân Sự 20B');
    const member = await person('member', 'Nhân Viên 20B');
    const viewer = await person('viewer', 'Người Xem 20B');

    const { orgId, slug } = await createOrg(rt, asUser(owner), `Cty Stage 20B ${tag}`);
    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'admin'),
              ($1, $3, 'member'),
              ($1, $4, 'viewer')`,
      [orgId, admin, member, viewer],
    );

    const exec = <T>(userId: string, command: string, input: unknown) =>
      rt.execute<T>(command, input, { actor: asUser(userId), orgId, idempotencyKey: randomUUID() });

    const query = <T>(userId: string, q: string, input: unknown) =>
      rt.query<T>(q, input, { actor: asUser(userId), orgId });

    return { orgId, slug, owner, admin, member, viewer, exec, query };
  }

  beforeAll(async () => {
    const rootPool = new pg.Pool({ connectionString: ADMIN });
    await rootPool.query(`CREATE DATABASE ${dbName}`);
    await rootPool.end();

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'app_pw' });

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

  it('enforces zero-PII ai_source (D1..Dn, E1..En), RBAC 403, tenant/entity 404, AI-off & over_budget fallback, and clean audit rows', async () => {
    const o = await setupOrg();
    const otherOrg = await setupOrg();

    const entities = await o.query<{ id: string; isDefault: boolean }[]>(
      o.owner,
      'kernel.legal_entity.list',
      {},
    );
    const defaultEntityId = entities.find((e) => e.isDefault)?.id ?? entities[0]!.id;
    const branchEntity = await o.exec<{ id: string }>(o.owner, 'kernel.legal_entity.create', {
      name: 'Chi nhanh Bi Mat 20B',
      kind: 'branch',
      taxCode: null,
      parentId: defaultEntityId,
    });

    const deptSales = await o.exec<{ departmentId: string }>(o.admin, 'hr.department.add', {
      legalEntityId: defaultEntityId,
      name: 'Phòng Kinh Doanh Tuyệt Mật',
      code: 'KD-SECRET',
      payFunction: 'sales',
    });

    const emp1 = await o.exec<HrWritten>(o.admin, 'hr.payroll.employee.add', {
      legalEntityId: defaultEntityId,
      displayName: 'Nguyễn Văn Bí Mật',
      departmentId: deptSales.departmentId,
      identityNumber: '079091000888',
      accountNumber: '19008888777766',
      bankCode: 'VCB',
      employment: {
        effectiveFrom: '2026-01-01',
        contractType: 'indefinite',
        region: 'I',
        baseWage: '15000000',
      },
    });
    const emp2 = await o.exec<HrWritten>(o.admin, 'hr.payroll.employee.add', {
      legalEntityId: defaultEntityId,
      displayName: 'Trần Thị Riêng Tư',
      departmentId: deptSales.departmentId,
      employment: {
        effectiveFrom: '2026-03-01',
        contractType: 'indefinite',
        region: 'I',
        baseWage: '12000000',
      },
    });

    const otherEmp = await otherOrg.exec<HrWritten>(otherOrg.admin, 'hr.payroll.employee.add', {
      displayName: 'Nhân Viên Org Khác',
      employment: {
        effectiveFrom: '2026-01-01',
        contractType: 'indefinite',
        region: 'I',
        baseWage: '14000000',
      },
    });
    expect(otherEmp.employeeId).toBeTruthy();

    const febRun = await o.exec<HrRunWritten>(o.admin, 'hr.payroll.run.open', {
      legalEntityId: defaultEntityId,
      month: '2026-02',
      workingDays: '24',
    });
    const marRun = await o.exec<HrRunWritten>(o.admin, 'hr.payroll.run.open', {
      legalEntityId: defaultEntityId,
      month: '2026-03',
      workingDays: '26',
    });

    // Give emp1 a bonus in March so |deltaNet| > 0 and reasons include bonus_or_retro
    const marSheet = await o.query<{ lines: Array<{ id: string; employeeId: string }> }>(
      o.admin,
      'hr.payroll.run.sheet',
      { runId: marRun.runId },
    );
    const emp1MarLine = marSheet.lines.find((l) => l.employeeId === emp1.employeeId)!;
    await o.exec(o.admin, 'hr.payroll.line.inputs.set', {
      lineId: emp1MarLine.id,
      inputs: {
        bonus: '5000000',
      },
    });

    const branchFebRun = await o.exec<HrRunWritten>(o.admin, 'hr.payroll.run.open', {
      legalEntityId: branchEntity.id,
      month: '2026-02',
      workingDays: '24',
    });
    const otherOrgRun = await otherOrg.exec<HrRunWritten>(otherOrg.admin, 'hr.payroll.run.open', {
      month: '2026-03',
      workingDays: '26',
    });

    // 1. Non-admin member & viewer get 403 FORBIDDEN on ai_source and ai_audit
    await expect(
      o.query(o.member, 'hr.payroll.variance.ai_source', { runId: marRun.runId }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(
      o.query(o.viewer, 'hr.payroll.variance.ai_source', { runId: marRun.runId }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(
      o.exec(o.member, 'hr.payroll.variance.ai_audit', {
        runId: marRun.runId,
        outcome: 'off',
        language: 'vi',
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    // 2. Cross-tenant 404 and cross-entity baseline 404
    await expect(
      o.query(o.admin, 'hr.payroll.variance.ai_source', { runId: otherOrgRun.runId }),
    ).rejects.toMatchObject({ code: 'HR_RUN_NOT_FOUND', status: 404 });
    await expect(
      o.query(o.admin, 'hr.payroll.variance.ai_source', {
        runId: marRun.runId,
        baselineRunId: branchFebRun.runId,
      }),
    ).rejects.toMatchObject({ code: 'HR_RUN_NOT_FOUND', status: 404 });

    // 3. Zero-PII enforcement in hr.payroll.variance.ai_source
    const source = await o.query<HrPayrollVarianceAiSource>(o.admin, 'hr.payroll.variance.ai_source', {
      runId: marRun.runId,
      baselineRunId: febRun.runId,
    });
    expect(zHrPayrollVarianceAiSource.parse(source)).toBeTruthy();
    expect(source.departments).toHaveLength(1);
    expect(source.departments[0]!.alias).toBe('D1');
    expect(source.movers.length).toBe(2);
    expect(source.movers.map((m) => m.alias)).toEqual(['E1', 'E2']);
    expect(source.movers.every((m) => m.departmentAlias === 'D1')).toBe(true);
    expect(source.movers.length).toBeLessThanOrEqual(HR_PAYROLL_VARIANCE_AI_MOVERS_MAX);

    const serializedSource = JSON.stringify(source);
    expect(serializedSource).not.toContain('Nguyễn Văn Bí Mật');
    expect(serializedSource).not.toContain('Trần Thị Riêng Tư');
    expect(serializedSource).not.toContain('Phòng Kinh Doanh Tuyệt Mật');
    expect(serializedSource).not.toContain('KD-SECRET');
    expect(serializedSource).not.toContain('079091000888');
    expect(serializedSource).not.toContain('19008888777766');
    expect(serializedSource).not.toContain(emp1.employeeId);
    expect(serializedSource).not.toContain(emp2.employeeId);
    expect(serializedSource).not.toContain(deptSales.departmentId);

    const ports: HrPayrollVarianceAiPorts = {
      readSource: (q) => o.query<HrPayrollVarianceAiSource>(o.admin, 'hr.payroll.variance.ai_source', q),
      recordAudit: (auditIn) => o.exec(o.admin, 'hr.payroll.variance.ai_audit', auditIn),
      isAiStopped: async () => false,
    };

    // 4. AI-off deterministic fallback
    const offRes: HrPayrollVarianceDigestResult = await summarizeHrPayrollVarianceWithLy(
      hrPayrollVarianceAi(null, new DraftBudget()),
      ports,
      rt,
      o.orgId,
      asUser(o.admin),
      { runId: marRun.runId, baselineRunId: febRun.runId, lang: 'vi' },
      { admit: async () => {}, record: async () => {} },
    );
    expect(offRes.ai).toBe('off');
    expect(offRes.tainted).toBe(true);
    expect(offRes.summary).toContain('2026-03');
    expect(offRes.summary).toContain('2026-02');
    expect(offRes.highlights.some((h) => h.includes('D1'))).toBe(true);
    expect(offRes.highlights.some((h) => h.includes('E1'))).toBe(true);
    expect(offRes.nextActions.length).toBeGreaterThan(0);

    // 5. Metered AI-on check: verify zero PII reaches prompt
    let capturedPrompt = '';
    const usedRes = await summarizeHrPayrollVarianceWithLy(
      hrPayrollVarianceAi(
        {
          hrPayrollVarianceDigest: async (digestIn, opts) =>
            askPayrollVarianceDigest(digestIn, {
              ...opts,
              generate: async ({ prompt }) =>
                metered('hr.payroll_variance_digest', async () => {
                  capturedPrompt = prompt;
                  return {
                    output: {
                      summary: `Kỳ 2026-03 so với 2026-02 có ${digestIn.source.headcount.joiners} nhân sự mới và D1 biến động chính.`,
                      highlights: ['E1 (D1) có biến động thu nhập từ thưởng.'],
                      nextActions: ['Nhân sự kiểm tra chi tiết E1 trước khi duyệt kỳ lương.'],
                    },
                    usage: { inputTokens: 100, outputTokens: 45 },
                  };
                }),
            }),
        },
        new DraftBudget(),
      ),
      ports,
      rt,
      o.orgId,
      asUser(o.admin),
      { runId: marRun.runId, baselineRunId: febRun.runId, lang: 'vi' },
      { admit: async () => {}, record: async () => {} },
    );
    expect(usedRes.ai).toBe('used');
    expect(capturedPrompt).toContain('D1 | hcBaseline=');
    expect(capturedPrompt).toContain('E1 | dept=D1');
    expect(capturedPrompt).not.toContain('Nguyễn Văn Bí Mật');
    expect(capturedPrompt).not.toContain('Trần Thị Riêng Tư');
    expect(capturedPrompt).not.toContain('Phòng Kinh Doanh Tuyệt Mật');
    expect(capturedPrompt).not.toContain('079091000888');
    expect(capturedPrompt).not.toContain('19008888777766');
    expect(capturedPrompt).not.toContain(marRun.runId);
    expect(capturedPrompt).not.toContain(febRun.runId);

    // 6. Budget exhaustion -> over_budget deterministic fallback
    const overBudgetRes = await summarizeHrPayrollVarianceWithLy(
      hrPayrollVarianceAi(
        {
          hrPayrollVarianceDigest: async (digestIn, opts) =>
            askPayrollVarianceDigest(digestIn, {
              ...opts,
              generate: async () =>
                metered('hr.payroll_variance_digest', async () => ({
                  output: { summary: 'unused', highlights: [], nextActions: [] },
                  usage: { inputTokens: 0, outputTokens: 0 },
                })),
            }),
        },
        new DraftBudget(),
      ),
      ports,
      rt,
      o.orgId,
      asUser(o.admin),
      { runId: marRun.runId, baselineRunId: febRun.runId, lang: 'en' },
      {
        admit: async () => {
          throw new AiBudgetExhaustedError('module', 'monthly');
        },
        record: async () => {},
      },
    );
    expect(overBudgetRes.ai).toBe('over_budget');
    expect(overBudgetRes.summary).toContain('Payroll 2026-03 vs baseline 2026-02');

    // 7. DraftBudget ticket exhaustion -> over_budget deterministic fallback and audit
    const tightBudget = new DraftBudget({ perUserPerMinute: 1 });
    expect(tightBudget.take(o.orgId, o.admin).allowed).toBe(true);
    const ticketExhaustedRes = await summarizeHrPayrollVarianceWithLy(
      hrPayrollVarianceAi(
        {
          hrPayrollVarianceDigest: async () => {
            throw new Error('should not invoke reader when DraftBudget ticket is exhausted');
          },
        },
        tightBudget,
      ),
      ports,
      rt,
      o.orgId,
      asUser(o.admin),
      { runId: marRun.runId, baselineRunId: febRun.runId, lang: 'vi' },
      { admit: async () => {}, record: async () => {} },
    );
    expect(ticketExhaustedRes.ai).toBe('over_budget');
    expect(ticketExhaustedRes.summary).toContain('2026-03');

    // 8. Audit rows filter AND outcome = 'ok' and contain zero PII
    const auditRows = await adminPool.query<{ detail: string }>(
      `SELECT detail::text AS detail
         FROM ludy_kernel.audit_event
        WHERE org_id = $1 AND command = 'hr.payroll.variance.ai_audit' AND outcome = 'ok'
        ORDER BY id`,
      [o.orgId],
    );
    expect(auditRows.rows.length).toBe(4);
    expect(JSON.parse(auditRows.rows[3]!.detail)).toMatchObject({ outcome: 'over_budget' });
    for (const row of auditRows.rows) {
      expect(row.detail).not.toContain('Nguyễn Văn Bí Mật');
      expect(row.detail).not.toContain('Phòng Kinh Doanh Tuyệt Mật');
      expect(row.detail).not.toContain('079091000888');
      expect(row.detail).not.toContain('19008888777766');
      expect(row.detail).toContain('outcome');
      expect(row.detail).toContain('moverCount');
    }
  });
});
