// SPDX-License-Identifier: AGPL-3.0-only
// Stage 18 S18-3 PostgreSQL 17 DB integration tests (#7866):
// Metered & pseudonymized Ly coworker (`hr.shift_schedule_check` / `hr.shift.schedule_ai`)
// verifying RBAC 403 for member/viewer, org_id + legal-entity L1 scoping, AI-off deterministic fallback,
// metered AI-on zero-PII prompt guarantee, bounded counts, and PII-free audit rows (`AND outcome = 'ok'`).
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from 'kysely';
import { metered, runShiftScheduleCheck } from '@ludy/agent';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type {
  HrShiftAssignmentView,
  HrShiftOpenSlotView,
  HrShiftScheduleAiResult,
  HrShiftTemplateSeedResult,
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
  shiftScheduleAiSource,
  type HrShiftScheduleAiSource,
} from '@ludy/mod-hr';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import {
  checkHrShiftScheduleWithLy,
  hrShiftScheduleAi,
  type HrShiftScheduleAiPorts,
} from '../src/hr-shift-schedule-ai.ts';
import { createSessionStatusSource } from '../src/sessions.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('HR Stage 18 S18-3 Ly shift schedule check AI (#7866)', () => {
  const dbName = `ludy_test_hr18c_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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
        issuer: 'hr18c',
        subject: `${role}-${tag}`,
        email: `${role}-${tag}@hr18c.test`,
        name,
      });

    const owner = await person('owner', 'Chủ Doanh Nghiệp 18C');
    const admin = await person('admin', 'Quản Trị Nhân Sự 18C');
    const member = await person('member', 'Nhân Viên 18C');
    const viewer = await person('viewer', 'Người Xem 18C');

    const { orgId, slug } = await createOrg(rt, asUser(owner), `Cty Stage 18C ${tag}`);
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
      name: 'Chi nhanh Ha Noi 18C',
      kind: 'branch',
      taxCode: null,
      parentId: defaultEntityId,
    });

    // Seed default 4 SME templates in org 1 default entity
    const seeded = await o.exec<HrShiftTemplateSeedResult>(o.admin, 'hr.shift.template.seed_defaults', {
      legalEntityId: defaultEntityId,
    });
    const tplSang = seeded.templates.find((t) => t.code === 'CA_SANG')!;
    const tplChieu = seeded.templates.find((t) => t.code === 'CA_CHIEU')!;
    const tplDem = seeded.templates.find((t) => t.code === 'CA_DEM')!;
    const tplHc = seeded.templates.find((t) => t.code === 'CA_HC')!;
    expect(tplSang && tplChieu && tplDem && tplHc).toBeTruthy();

    // Create 2 active employees in default entity and 1 in branch entity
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

    // Other org employee must never leak into org 1
    await otherOrg.exec<HrWritten>(otherOrg.admin, 'hr.payroll.employee.add', {
      displayName: 'Nhân Viên Tổ Chức Khác',
      employment: {
        effectiveFrom: '2026-01-01',
        contractType: 'indefinite',
        region: 'I',
        baseWage: '14000000',
      },
    });

    const weekStart = '2026-12-07';
    // Assign emp1:
    // - 2026-12-07 CA_CHIEU (14:00-22:00, draft)
    // - 2026-12-08 CA_SANG (06:00-14:00, draft) -> 8h rest (< 12h short-rest conflict!)
    // - 2026-12-09 CA_DEM & 2026-12-10 CA_DEM -> night shift concentration (2 vs 0)
    await o.exec<HrShiftAssignmentView>(o.admin, 'hr.shift.assignment.upsert', {
      legalEntityId: defaultEntityId,
      employeeId: emp1.employeeId,
      shiftTemplateId: tplChieu.id,
      workDate: '2026-12-07',
      publishStatus: 'draft',
      note: 'Ghi chu nhay cam Khong Gui AI',
    });
    await o.exec<HrShiftAssignmentView>(o.admin, 'hr.shift.assignment.upsert', {
      legalEntityId: defaultEntityId,
      employeeId: emp1.employeeId,
      shiftTemplateId: tplSang.id,
      workDate: '2026-12-08',
      publishStatus: 'draft',
    });
    await o.exec<HrShiftAssignmentView>(o.admin, 'hr.shift.assignment.upsert', {
      legalEntityId: defaultEntityId,
      employeeId: emp1.employeeId,
      shiftTemplateId: tplDem.id,
      workDate: '2026-12-09',
      publishStatus: 'published',
    });
    await o.exec<HrShiftAssignmentView>(o.admin, 'hr.shift.assignment.upsert', {
      legalEntityId: defaultEntityId,
      employeeId: emp1.employeeId,
      shiftTemplateId: tplDem.id,
      workDate: '2026-12-10',
      publishStatus: 'published',
    });
    await o.exec<HrShiftAssignmentView>(o.admin, 'hr.shift.assignment.upsert', {
      legalEntityId: defaultEntityId,
      employeeId: emp2.employeeId,
      shiftTemplateId: tplHc.id,
      workDate: '2026-12-07',
      publishStatus: 'published',
    });

    // Seed YTD approved overtime_request rows (each <= 24h per check constraint) for emp1 totaling 170h (85% of 200h annual cap)
    await adminPool.query(
      `INSERT INTO ludy_hr.overtime_request
         (org_id, legal_entity_id, employee_id, month, work_date, hours, day_type, is_night, status)
       SELECT $1, $2, $3, '2026-11', make_date(2026, 11, g.d), 21.25, 'weekday', false, 'approved'
       FROM generate_series(1, 8) AS g(d)`,
      [o.orgId, defaultEntityId, emp1.employeeId],
    );

    // Create an open shift slot on 2026-12-11 and let member (emp2) submit a pending claim
    const openSlot = await o.exec<HrShiftOpenSlotView>(o.admin, 'hr.shift.open_slot.create', {
      legalEntityId: defaultEntityId,
      shiftTemplateId: tplSang.id,
      workDate: '2026-12-11',
      slotsNeeded: 1,
      note: 'Can bo sung nguoi ca sang',
    });
    await o.exec(o.member, 'hr.self.shift.open_claim.submit', {
      openSlotId: openSlot.id,
      note: 'Xin nhan ca ngay thu Sau',
    });

    // RBAC: member and viewer are forbidden from reading source or recording audit
    await expect(
      o.query(o.member, 'hr.shift.schedule_ai_source', { weekStart, language: 'vi' }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(
      o.query(o.viewer, 'hr.shift.schedule_ai_source', { weekStart, language: 'vi' }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(
      o.exec(o.member, 'hr.shift.schedule_ai', {
        aiStatus: 'off',
        totalAssignments: 0,
        draftCount: 0,
        unfilledSlotsCount: 0,
        pendingOpenClaimsCount: 0,
        restConflictCount: 0,
        nightImbalanceCount: 0,
        nearOtCapCount: 0,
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
        shiftScheduleAiSource.handler(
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
          { legalEntityId: defaultEntityId, weekStart, language: 'vi', withAi: false },
        ),
      ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    });

    const ports: HrShiftScheduleAiPorts = {
      readSource: (ask) =>
        o.query<HrShiftScheduleAiSource>(o.admin, 'hr.shift.schedule_ai_source', ask),
      recordAudit: (auditInput) => o.exec(o.admin, 'hr.shift.schedule_ai', auditInput),
      isAiStopped: async () => false,
    };

    const source = await ports.readSource({ legalEntityId: defaultEntityId, weekStart, language: 'vi' });
    expect(source.counts.totalEmployees).toBe(2);
    expect(source.counts.totalAssignments).toBe(5);
    expect(source.counts.draftCount).toBe(2);
    expect(source.counts.publishedCount).toBe(3);
    expect(source.counts.openSlotsCount).toBe(1);
    expect(source.counts.unfilledSlotsCount).toBe(1);
    expect(source.counts.pendingOpenClaimsCount).toBe(1);
    expect(source.counts.restConflictCount).toBe(1);
    expect(source.counts.nightShiftCount).toBe(2);
    expect(source.counts.nightImbalanceCount).toBe(1);
    expect(source.counts.nearOtCapCount).toBe(1);
    expect(source.employees.some((e) => e.displayName === 'Nhân Viên Tổ Chức Khác')).toBe(false);
    expect(source.employees.some((e) => e.displayName === 'Phạm Chi Nhánh Hai')).toBe(false);
    expect(source.employees[0]!.alias).toBe('E1');
    expect(source.employees[0]!.displayName).toBe('Nguyễn Văn An');
    expect(source.employees[0]!.restConflictCount).toBe(1);
    expect(source.employees[0]!.nearOtCap).toBe(true);
    expect(source.forbiddenNames).toContain('Nguyễn Văn An');
    expect(source.forbiddenNames).toContain('Trần Thị Bình');

    // AI-off deterministic fallback
    const offResult: HrShiftScheduleAiResult = await checkHrShiftScheduleWithLy(
      hrShiftScheduleAi(null, new DraftBudget()),
      ports,
      rt,
      o.orgId,
      asUser(o.admin),
      { legalEntityId: defaultEntityId, weekStart, language: 'vi' },
      { admit: async () => {}, record: async () => {} },
    );
    expect(offResult.status).toBe('off');
    expect(offResult.usedAi).toBe(false);
    expect(offResult.tainted).toBe(true);
    expect(offResult.summary).toContain('5 ca phân công');
    expect(offResult.highlights.some((h) => h.includes('E1'))).toBe(true);
    expect(offResult.nextActions.length).toBeGreaterThan(0);

    // Metered AI-on check: verify zero PII reaches prompt
    let capturedPrompt = '';
    const onResult: HrShiftScheduleAiResult = await checkHrShiftScheduleWithLy(
      hrShiftScheduleAi(
        {
          hrShiftScheduleCheck: async (promptInput, opts) =>
            runShiftScheduleCheck(promptInput, {
              ...opts,
              generate: async ({ prompt }) =>
                metered('hr.shift_schedule_check', async () => {
                  capturedPrompt = prompt;
                  return {
                    output: {
                      summary:
                        'Tuần 2026-12-07 đến 2026-12-13 có 5 ca phân công (2 nháp), 1 ca trống chưa đủ và 1 lỗi nghỉ dưới 12 giờ.',
                      highlights: [
                        'E1 có 1 lần nghỉ giữa ca dưới 12 giờ và đạt 170/200 giờ OT năm (85%).',
                        'Ngày 2026-12-11 (CA_SANG) còn 1 ca trống và 1 đăng ký chờ duyệt.',
                      ],
                      nextActions: [
                        'Quản lý điều chỉnh ca của E1 và duyệt 1 đăng ký nhận ca trống trước khi phát hành tuần.',
                      ],
                    },
                    usage: { inputTokens: 85, outputTokens: 40 },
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
      { legalEntityId: defaultEntityId, weekStart, language: 'vi' },
      { admit: async () => {}, record: async () => {} },
    );
    expect(onResult.status).toBe('used');
    expect(onResult.usedAi).toBe(true);
    expect(capturedPrompt).toContain('E1 | shifts=4');
    expect(capturedPrompt).not.toContain('Nguyễn Văn An');
    expect(capturedPrompt).not.toContain('Trần Thị Bình');
    expect(capturedPrompt).not.toContain(emp1.employeeId);
    expect(capturedPrompt).not.toContain(emp2.employeeId);
    expect(capturedPrompt).not.toContain('Ghi chu nhay cam Khong Gui AI');
    expect(capturedPrompt).not.toContain('15000000');

    // Audit rows filter AND outcome = 'ok' and contain counts/status only, never PII
    const auditRows = await adminPool.query<{ detail: string }>(
      `SELECT detail::text AS detail
         FROM ludy_kernel.audit_event
        WHERE org_id = $1 AND command = 'hr.shift.schedule_ai' AND outcome = 'ok'
        ORDER BY id`,
      [o.orgId],
    );
    expect(auditRows.rows.length).toBe(2);
    for (const row of auditRows.rows) {
      expect(row.detail).not.toContain('Nguyễn Văn An');
      expect(row.detail).not.toContain('Trần Thị Bình');
      expect(row.detail).toContain('restConflictCount');
      expect(row.detail).toContain('nearOtCapCount');
    }
  });
});
