// SPDX-License-Identifier: AGPL-3.0-only
// Stage 19 S19-3 PostgreSQL 17 DB integration tests (#8007):
// Metered & pseudonymized Ly coworker (`hr.timesheet_freeze_check` / `hr.timesheet_period.ai_audit`)
// verifying RBAC 403 for plain member/viewer, L1 department + legal-entity scoping, AI-off deterministic
// fallback, metered AI-on zero-PII prompt guarantee (zero names, zero dispute_reason/resolution_note),
// and PII-free audit rows (`AND outcome = 'ok'`).
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from 'kysely';
import { metered, runTimesheetFreezeCheck } from '@ludy/agent';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type {
  HrTimesheetFreezeAiResult,
  HrTimesheetPeriodPublishResult,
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
  hrCommands,
  hrQueries,
  timesheetFreezeAiSource,
  type HrTimesheetFreezeAiSource,
} from '@ludy/mod-hr';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import {
  checkHrTimesheetFreezeWithLy,
  hrTimesheetFreezeAi,
  type HrTimesheetFreezeAiPorts,
} from '../src/hr-timesheet-freeze-ai.ts';
import { createSessionStatusSource } from '../src/sessions.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('HR Stage 19 S19-3 Ly timesheet freeze check AI (#8007)', () => {
  const dbName = `ludy_test_hr19c_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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
        issuer: 'hr19c',
        subject: `${role}-${tag}`,
        email: `${role}-${tag}@hr19c.test`,
        name,
      });

    const owner = await person('owner', 'Chủ Doanh Nghiệp 19C');
    const admin = await person('admin', 'Quản Trị Nhân Sự 19C');
    const member = await person('member', 'Nhân Viên 19C');
    const viewer = await person('viewer', 'Người Xem 19C');

    const { orgId, slug } = await createOrg(rt, asUser(owner), `Cty Stage 19C ${tag}`);
    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'admin'),
              ($1, $3, 'member'),
              ($1, $4, 'viewer')`,
      [orgId, admin, member, viewer],
    );

    const exec = <T>(userId: string, command: string, input: unknown) =>
      rt.execute<T>(command, input, { actor: asUser(userId), orgId });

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

  it('enforces RBAC, org_id + L1 legal-entity scoping, AI-off fallback, zero-PII prompt, and clean audit rows', async () => {
    const o = await setupOrg();
    const otherOrg = await setupOrg();

    const entities = await o.query<{ id: string; isDefault: boolean }[]>(
      o.owner,
      'kernel.legal_entity.list',
      {},
    );
    const defaultEntityId = entities.find((e) => e.isDefault)?.id ?? entities[0]!.id;
    const branchEntity = await o.exec<{ id: string }>(o.owner, 'kernel.legal_entity.create', {
      name: 'Chi nhanh Ha Noi 19C',
      kind: 'branch',
      taxCode: null,
      parentId: defaultEntityId,
    });

    const emp1 = await o.exec<HrWritten>(o.admin, 'hr.payroll.employee.add', {
      legalEntityId: defaultEntityId,
      displayName: 'Nguyễn Văn An',
      employment: {
        effectiveFrom: '2026-01-01',
        contractType: 'indefinite',
        region: 'I',
        baseWage: '15000000',
      },
    });
    const emp2 = await o.exec<HrWritten>(o.admin, 'hr.payroll.employee.add', {
      legalEntityId: defaultEntityId,
      displayName: 'Trần Thị Bình',
      employment: {
        effectiveFrom: '2026-01-01',
        contractType: 'indefinite',
        region: 'I',
        baseWage: '12000000',
      },
    });
    await o.exec(o.admin, 'hr.payroll.employee.link_member', {
      employeeId: emp2.employeeId,
      userId: o.member,
    });

    await o.exec<HrWritten>(o.admin, 'hr.payroll.employee.add', {
      legalEntityId: branchEntity.id,
      displayName: 'Phạm Chi Nhánh Hai',
      employment: {
        effectiveFrom: '2026-01-01',
        contractType: 'indefinite',
        region: 'I',
        baseWage: '14000000',
      },
    });

    await otherOrg.exec<HrWritten>(otherOrg.admin, 'hr.payroll.employee.add', {
      displayName: 'Nhân Viên Tổ Chức Khác',
      employment: {
        effectiveFrom: '2026-01-01',
        contractType: 'indefinite',
        region: 'I',
        baseWage: '14000000',
      },
    });

    const month = '2026-12';
    // Seed a missing-checkout attendance log for emp1 in 2026-12
    await adminPool.query(
      `INSERT INTO ludy_hr.attendance_log
         (org_id, legal_entity_id, employee_id, work_date, checked_in_at, checked_out_at, check_in_method, status)
       VALUES ($1, $2, $3, '2026-12-03', '2026-12-03T01:30:00Z', NULL, 'manual', 'missing_checkout')`,
      [o.orgId, defaultEntityId, emp1.employeeId],
    );

    await o.exec<HrTimesheetPeriodPublishResult>(o.admin, 'hr.timesheet_period.publish', {
      legalEntityId: defaultEntityId,
      month,
      notifyEmployees: false,
    });

    // Member (emp2) disputes their confirmation with a free-text note that MUST NOT enter the prompt
    const selfList = await o.query<{ items: Array<{ confirmation: { id: string } }> }>(
      o.member,
      'hr.self.timesheet.list',
      { month },
    );
    const memberConfId = selfList.items[0]!.confirmation.id;
    await o.exec(o.member, 'hr.self.timesheet.dispute', {
      confirmationId: memberConfId,
      reason: 'Ly do nhay cam Khong Gui AI 0901234567',
    });

    // RBAC: non-manager member and viewer are forbidden from reading AI source or recording audit
    await expect(
      o.query(o.member, 'hr.timesheet_period.ai_source', { month, language: 'vi' }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(
      o.query(o.viewer, 'hr.timesheet_period.ai_source', { month, language: 'vi' }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(
      o.exec(o.member, 'hr.timesheet_period.ai_audit', {
        aiStatus: 'off',
        month,
        periodStatus: 'published',
        totalEmployees: 0,
        pendingCount: 0,
        disputedCount: 0,
        missingCheckoutEmployees: 0,
        pendingCorrectionsCount: 0,
        lockReady: false,
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    // L1 legal-entity scoping guard: admin sealed to branchEntity cannot query defaultEntityId
    const adminDb = createDb(adminPool);
    await adminDb.transaction().execute(async (trx) => {
      await sql`SELECT ludy_kernel.ctx_write(jsonb_build_object(
        'v', 1,
        'org', ${o.orgId}::uuid,
        'actor', 'user',
        'user', ${o.admin}::uuid,
        'role', 'admin',
        'le_scope', jsonb_build_array(${branchEntity.id}::text),
        'flags', '[]'::jsonb
      ))`.execute(trx);
      await expect(
        timesheetFreezeAiSource.handler(
          {
            trx,
            orgId: o.orgId,
            actor: asUser(o.admin),
            role: 'admin',
            query: async () => ({ status: 'not_installed' as const, module: 'hr' }),
            reviserOf: () => null,
            agent: null,
            memberVy: null,
            installed: () => true,
            command: () => null,
            open: async () => ({ erased: true as const }),
            openMany: async () => [],
          },
          { legalEntityId: defaultEntityId, month, language: 'vi', withAi: false },
        ),
      ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    });

    const ports: HrTimesheetFreezeAiPorts = {
      readSource: (ask) =>
        o.query<HrTimesheetFreezeAiSource>(o.admin, 'hr.timesheet_period.ai_source', ask),
      recordAudit: (auditInput) => o.exec(o.admin, 'hr.timesheet_period.ai_audit', auditInput),
      isAiStopped: async () => false,
    };

    const source = await ports.readSource({ legalEntityId: defaultEntityId, month, language: 'vi' });
    expect(source.counts.totalEmployees).toBe(2);
    expect(source.counts.disputedCount).toBe(1);
    expect(source.counts.pendingCount).toBe(1);
    expect(source.counts.missingCheckoutEmployees).toBe(1);
    expect(source.counts.lockReady).toBe(false);
    expect(source.employees.some((e) => e.displayName === 'Nhân Viên Tổ Chức Khác')).toBe(false);
    expect(source.employees.some((e) => e.displayName === 'Phạm Chi Nhánh Hai')).toBe(false);
    expect(source.employees[0]!.alias).toBe('E1');
    expect(source.forbiddenNames).toContain('Nguyễn Văn An');
    expect(source.forbiddenNames).toContain('Trần Thị Bình');
    expect(source.forbiddenNames).toContain('Ly do nhay cam Khong Gui AI 0901234567');

    // AI-off deterministic fallback
    const offResult: HrTimesheetFreezeAiResult = await checkHrTimesheetFreezeWithLy(
      hrTimesheetFreezeAi(null, new DraftBudget()),
      ports,
      rt,
      o.orgId,
      asUser(o.admin),
      { legalEntityId: defaultEntityId, month, language: 'vi' },
      { admit: async () => {}, record: async () => {} },
    );
    expect(offResult.status).toBe('off');
    expect(offResult.usedAi).toBe(false);
    expect(offResult.tainted).toBe(true);
    expect(offResult.summary).toContain('2 nhân sự');
    expect(offResult.highlights.some((h) => h.includes('E1'))).toBe(true);
    expect(offResult.nextActions.length).toBeGreaterThan(0);

    // Metered AI-on check: verify zero PII and zero dispute reason reach prompt
    let capturedPrompt = '';
    const onResult: HrTimesheetFreezeAiResult = await checkHrTimesheetFreezeWithLy(
      hrTimesheetFreezeAi(
        {
          hrTimesheetFreezeCheck: async (promptInput, opts) =>
            runTimesheetFreezeCheck(promptInput, {
              ...opts,
              generate: async ({ prompt }) =>
                metered('hr.timesheet_freeze_check', async () => {
                  capturedPrompt = prompt;
                  return {
                    output: {
                      summary:
                        'Tháng 2026-12 có 2 nhân sự (0 đã xác nhận, 1 chờ xác nhận, 1 đang phản hồi) và 1 người thiếu giờ ra.',
                      highlights: ['E2 đang phản hồi công và E1 còn thiếu giờ ra.'],
                      nextActions: [
                        'Nhân sự xử lý phản hồi của E2 và đối soát giờ ra của E1 trước khi khóa kỳ.',
                      ],
                    },
                    usage: { inputTokens: 80, outputTokens: 38 },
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
      { legalEntityId: defaultEntityId, month, language: 'vi' },
      { admit: async () => {}, record: async () => {} },
    );
    expect(onResult.status).toBe('used');
    expect(onResult.usedAi).toBe(true);
    expect(capturedPrompt).toContain('E1 | status=pending');
    expect(capturedPrompt).toContain('E2 | status=disputed');
    expect(capturedPrompt).not.toContain('Nguyễn Văn An');
    expect(capturedPrompt).not.toContain('Trần Thị Bình');
    expect(capturedPrompt).not.toContain(emp1.employeeId);
    expect(capturedPrompt).not.toContain(emp2.employeeId);
    expect(capturedPrompt).not.toContain('Ly do nhay cam Khong Gui AI 0901234567');
    expect(capturedPrompt).not.toContain('15000000');

    // Audit rows filter AND outcome = 'ok' and contain counts/status only, never PII
    const auditRows = await adminPool.query<{ detail: string }>(
      `SELECT detail::text AS detail
         FROM ludy_kernel.audit_event
        WHERE org_id = $1 AND command = 'hr.timesheet_period.ai_audit' AND outcome = 'ok'
        ORDER BY id`,
      [o.orgId],
    );
    expect(auditRows.rows.length).toBe(2);
    for (const row of auditRows.rows) {
      expect(row.detail).not.toContain('Nguyễn Văn An');
      expect(row.detail).not.toContain('Trần Thị Bình');
      expect(row.detail).not.toContain('Ly do nhay cam');
      expect(row.detail).toContain('disputedCount');
      expect(row.detail).toContain('missingCheckoutEmployees');
    }
  });
});
