// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 8D DB integration, RBAC, privacy-lock, AI, PDPL erasure & org_purge tests (#5425) on PostgreSQL 17:
// 1. Offboarding checklist bootstrap, Stage 6C unreturned asset gate, workspace access revocation,
//    settlement preview (decimal strings), termination completion, and printable Vietnamese PDF minutes.
// 2. Manager-employee 1:1 OKR check-in notes: strict RLS & RPC scoping (L1 department manager, self employee,
//    owner/admin; outsider peer & viewer see 0 rows and fail writes), employee reflection-only guard,
//    and metered Ly 1:1 action-item summary draft (AI on + AI off fallback).
// 3. Anonymous pulse eNPS surveys: 1 submission per employee uniqueness, zero respondent IDs/scores leaked,
//    strict < 5 SQL & RPC privacy lock (at 4 responses) unlocking at the 5th response, and Ly theme summary
//    spending 0 model calls when < 5 responses.
// 4. Direct SQL DELETE privilege refusal (`42501`), `le_scope` isolation, cross-tenant isolation,
//    PDPL `hr.payroll.employee.erase` scrubbing all 3 employee-linked tables, and `ludy_kernel.org_purge`.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type {
  HrAssetWriteResult,
  HrDepartmentWritten,
  HrOffboardingBootstrapResult,
  HrOffboardingChecklistView,
  HrOffboardingCompleteTerminationResult,
  HrOffboardingPdfResult,
  HrOffboardingRevokeAccessResult,
  HrOffboardingTaskWriteResult,
  HrOkrObjectiveMutationResult,
  HrOneOnOneListResult,
  HrOneOnOneWriteResult,
  HrPulseAggregateView,
  HrPulseSurveyView,
  HrPulseSurveyWriteResult,
  HrSelfPulseSubmitResult,
  HrSelfPulseSurveyView,
  HrWritten,
} from '@ludy/kernel-contract';
import {
  CredentialVault,
  Runtime,
  SUBJECT_WRAP_INFO,
  SubjectVault,
  parseVaultKey,
  sha256Hex,
  type BlobStore,
} from '@ludy/kernel-runtime';
import { hrCommands, hrQueries, type HrOneOnOneAiSource, type HrPulseThemeAiSource } from '@ludy/mod-hr';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import {
  draftOneOnOneSummary,
  hrStage8dAi,
  summarizePulseSurveyThemes,
  type HrStage8dPorts,
} from '../src/hr-stage8d-ai.ts';
import { orgPurgeCommand, purgeOrg } from '../src/org-purge.ts';
import { createSessionStatusSource } from '../src/sessions.ts';
import { enterUser } from './context-token.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

class MemoryStore implements BlobStore {
  readonly blobs = new Map<string, Uint8Array>();
  async put(key: string, bytes: Uint8Array) {
    this.blobs.set(key, bytes);
    return `content:${sha256Hex(bytes)}`;
  }
  async get(key: string) {
    const b = this.blobs.get(key);
    if (!b) throw new Error(`missing blob ${key}`);
    return b;
  }
  async delete(key: string) {
    this.blobs.delete(key);
  }
}

suite('HR Stage 8D offboarding, 1:1 OKR notes & anonymous pulse eNPS (#5425)', () => {
  const dbName = `ludy_test_hr8d_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let adminPool: pg.Pool;
  let appPool: pg.Pool;
  let workerPool: pg.Pool;
  let rt: Runtime;
  let workerRt: Runtime;
  const store = new MemoryStore();
  const root = parseVaultKey(randomBytes(32).toString('base64'));
  const subjectVault = new SubjectVault(new CredentialVault([root]).deriveKeys(SUBJECT_WRAP_INFO));

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const, sessionId: randomUUID() });
  const asMfa = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal2' as const,
    sessionId: randomUUID(),
    mfaAt: Math.floor(Date.now() / 1000),
  });

  async function setupStage8dOrg() {
    const tag = randomUUID().slice(0, 8);
    const db = createDb(appPool);
    const person = (role: string, name: string) =>
      upsertIdentity(db, { issuer: 'hr8d', subject: `${role}-${tag}`, email: `${role}-${tag}@hr8d.test`, name });

    const owner = await person('owner', 'Chủ Doanh Nghiệp');
    const admin = await person('admin', 'Quản Trị Nhân Sự');
    const managerL1 = await person('mgr', 'Lê Hoàng Nam');
    const staff1 = await person('s1', 'Nguyễn Minh Khôi');
    const staff2 = await person('s2', 'Trần Thu Hà');
    const staff3 = await person('s3', 'Phạm Quốc Bảo');
    const staff4 = await person('s4', 'Võ Ngọc Ánh');
    const staff5 = await person('s5', 'Đặng Gia Huy');
    const unlinked = await person('unlinked', 'Thành Viên Chưa Gắn');
    const viewer = await person('viewer', 'Người Xem');

    const { orgId } = await createOrg(rt, asUser(owner), `Cty Stage 8D ${tag}`);
    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'admin'),
              ($1, $3, 'member'),
              ($1, $4, 'member'),
              ($1, $5, 'member'),
              ($1, $6, 'member'),
              ($1, $7, 'member'),
              ($1, $8, 'member'),
              ($1, $9, 'member'),
              ($1, $10, 'viewer')`,
      [orgId, admin, managerL1, staff1, staff2, staff3, staff4, staff5, unlinked, viewer],
    );

    const exec = <T>(
      userId: string,
      command: string,
      input: unknown,
      actorOverride?: ReturnType<typeof asUser> | ReturnType<typeof asMfa>,
    ) => rt.execute<T>(command, input, { actor: actorOverride ?? asUser(userId), orgId });
    const query = <T>(userId: string, q: string, input: unknown) =>
      rt.query<T>(q, input, { actor: asUser(userId), orgId });

    const deptA = (
      await exec<HrDepartmentWritten>(owner, 'hr.department.add', {
        name: 'Phòng Kỹ thuật',
        code: 'ENG',
      })
    ).departmentId;
    await exec(owner, 'hr.department.set_manager', { departmentId: deptA, managerUserId: managerL1 });

    const deptB = (
      await exec<HrDepartmentWritten>(owner, 'hr.department.add', {
        name: 'Phòng Kinh doanh',
        code: 'SALES',
      })
    ).departmentId;

    const addStaff = async (name: string, userId: string, departmentId: string, baseWage = '15600000') => {
      const empId = (
        await exec<HrWritten>(
          owner,
          'hr.payroll.employee.add',
          {
            displayName: name,
            employment: {
              effectiveFrom: '2022-01-01',
              contractType: 'indefinite',
              region: 'I',
              payBasis: 'monthly',
              baseWage,
            },
          },
          asMfa(owner),
        )
      ).employeeId as string;
      await exec(owner, 'hr.payroll.employee.edit', { employeeId: empId, departmentId }, asMfa(owner));
      await exec(owner, 'hr.payroll.employee.link_member', { employeeId: empId, userId }, asMfa(owner));
      return empId;
    };

    const empMgr = await addStaff('Lê Hoàng Nam', managerL1, deptA, '22000000');
    const emp1 = await addStaff('Nguyễn Minh Khôi', staff1, deptA, '15600000');
    const emp2 = await addStaff('Trần Thu Hà', staff2, deptA, '14500000');
    const emp3 = await addStaff('Phạm Quốc Bảo', staff3, deptB, '14000000');
    const emp4 = await addStaff('Võ Ngọc Ánh', staff4, deptB, '14000000');
    const emp5 = await addStaff('Đặng Gia Huy', staff5, deptB, '14000000');

    const defaultLeId = (
      await adminPool.query<{ id: string }>(
        `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default LIMIT 1`,
        [orgId],
      )
    ).rows[0]!.id;

    return {
      orgId,
      defaultLeId,
      deptA,
      deptB,
      owner,
      admin,
      managerL1,
      staff1,
      staff2,
      staff3,
      staff4,
      staff5,
      unlinked,
      viewer,
      empMgr,
      emp1,
      emp2,
      emp3,
      emp4,
      emp5,
      exec,
      query,
    };
  }

  beforeAll(async () => {
    const baseClient = new pg.Client({ connectionString: ADMIN as string });
    await baseClient.connect();
    await baseClient.query(`CREATE DATABASE ${dbName}`);
    await baseClient.end();

    const parsed = new URL(ADMIN as string);
    parsed.pathname = `/${dbName}`;
    adminUrl = parsed.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });

    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'test-app-pw';
    const workerUrl = new URL(adminUrl);
    workerUrl.username = 'ludy_worker';
    workerUrl.password = 'test-worker-pw';

    adminPool = createPool({ connectionString: adminUrl, max: 4 });
    appPool = createPool({ connectionString: appUrl.toString(), max: 8 });
    workerPool = createPool({ connectionString: workerUrl.toString(), max: 4 });

    const rtOpts = {
      manifests: TEST_MANIFESTS,
      sessions: createSessionStatusSource('off'),
      subjectVault,
      readAuditKey: randomBytes(32),
      stepUp: 'required' as const,
    };
    rt = new Runtime(createDb(appPool), rtOpts).register({
      commands: [...kernelCommands, ...hrCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...hrQueries],
    });
    workerRt = new Runtime(createDb(workerPool), { manifests: TEST_MANIFESTS, subjectVault }).register({
      commands: [...kernelCommands, ...hrCommands, orgPurgeCommand({ store })],
      queries: [...kernelQueries({ inboundDomain: null }), ...hrQueries],
    });
  }, 120_000);

  afterAll(async () => {
    await appPool?.end();
    await workerPool?.end();
    await adminPool?.end();
    if (!ADMIN) return;
    const baseClient = new pg.Client({ connectionString: ADMIN });
    await baseClient.connect();
    await baseClient.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await baseClient.end();
  });

  it('enforces Stage 8D offboarding gates & PDF, 1:1 OKR RBAC & Ly draft, anonymous pulse >= 5 lock, DELETE refusal, PDPL erase, and org_purge', async () => {
    const o1 = await setupStage8dOrg();
    const o2 = await setupStage8dOrg();

    // =========================================================================
    // 1. Offboarding Checklist + Stage 6C Asset Gate + Access Revoke + PDF
    // =========================================================================
    const assignedAsset = await o1.exec<HrAssetWriteResult>(o1.admin, 'hr.assets.assign', {
      employeeId: o1.emp5,
      assetCode: 'TS-MBP-05',
      assetName: 'MacBook Pro M3',
      serialNumber: 'SN-STAGE8D-05',
      handedOverOn: '2025-02-01',
    });

    const boot = await o1.exec<HrOffboardingBootstrapResult>(o1.admin, 'hr.offboarding.bootstrap', {
      employeeId: o1.emp5,
      endedOn: '2026-12-31',
    });
    expect(boot.createdCount).toBeGreaterThanOrEqual(4);

    // Idempotent second bootstrap creates 0 duplicate tasks.
    const bootAgain = await o1.exec<HrOffboardingBootstrapResult>(o1.admin, 'hr.offboarding.bootstrap', {
      employeeId: o1.emp5,
      endedOn: '2026-12-31',
    });
    expect(bootAgain.createdCount).toBe(0);

    const addedTask = await o1.exec<HrOffboardingTaskWriteResult>(o1.admin, 'hr.offboarding.task.add', {
      employeeId: o1.emp5,
      title: 'Bàn giao danh sách khách hàng khu vực phía Nam',
      category: 'handover',
      dueOn: '2026-12-30',
      note: 'Bàn giao cho trưởng nhóm kinh doanh',
    });
    expect(addedTask.status).toBe('pending');

    const checklistBefore = await o1.query<HrOffboardingChecklistView>(o1.admin, 'hr.offboarding.checklist', {
      employeeId: o1.emp5,
      endedOn: '2026-12-31',
    });
    expect(checklistBefore.unreturnedAssetsCount).toBe(1);
    expect(checklistBefore.readyToCompleteTermination).toBe(false);
    expect(checklistBefore.linkedUserId).toBe(o1.staff5);
    expect(checklistBefore.settlement.totalEstimatedSettlementAmount).toMatch(/^\d+(\.\d{1,2})?$/);

    // Cannot mark asset-linked task completed while Stage 6C asset is still `assigned`.
    const assetTask = checklistBefore.tasks.find((t) => t.linkedAssetId === assignedAsset.assetId)!;
    await expect(
      o1.exec(o1.admin, 'hr.offboarding.task.update', { taskId: assetTask.id, status: 'completed' }),
    ).rejects.toMatchObject({ code: 'HR_UNRETURNED_ASSETS' });

    // Cannot complete termination without overrideNote while asset is unreturned (R3 step-up required).
    await expect(
      o1.exec(
        o1.owner,
        'hr.offboarding.complete_termination',
        {
          employeeId: o1.emp5,
          endedOn: '2026-12-31',
          confirmTermination: true,
          revokeWorkspaceAccess: true,
        },
        asMfa(o1.owner),
      ),
    ).rejects.toMatchObject({ code: 'HR_UNRETURNED_ASSETS' });

    // Return Stage 6C asset and complete remaining non-access tasks.
    await o1.exec(o1.admin, 'hr.assets.update_status', {
      assetId: assignedAsset.assetId,
      status: 'returned',
      returnedOn: '2026-12-29',
    });

    for (const t of checklistBefore.tasks) {
      if (t.category !== 'access') {
        await o1.exec(o1.admin, 'hr.offboarding.task.update', {
          taskId: t.id,
          status: 'completed',
        });
      }
    }

    // Printable Vietnamese PDF handover minutes with deterministic SHA-256.
    const pdfRes = await o1.query<HrOffboardingPdfResult>(o1.admin, 'hr.offboarding.pdf', {
      employeeId: o1.emp5,
      endedOn: '2026-12-31',
      includeSignTags: true,
    });
    expect(pdfRes.contentType).toBe('application/pdf');
    expect(Buffer.from(pdfRes.pdfBase64, 'base64').subarray(0, 8).toString('latin1')).toBe('%PDF-1.7');
    expect(pdfRes.filename).toContain('dang-gia-huy');

    // Assign `staff5` as manager of a temporary department so we verify `revoke_access` clears `manager_user_id` too.
    const deptTemp = (
      await o1.exec<HrDepartmentWritten>(o1.owner, 'hr.department.add', {
        name: 'Nhóm Dự Án Tạm',
        code: 'TMP',
      })
    ).departmentId;
    await o1.exec(o1.owner, 'hr.department.set_manager', { departmentId: deptTemp, managerUserId: o1.staff5 });

    // `hr.offboarding.revoke_access` requires `owner` + MFA step-up (`R3`): refuses `aal1` owner and `aal2` admin.
    await expect(
      o1.exec(o1.owner, 'hr.offboarding.revoke_access', {
        employeeId: o1.emp5,
        confirmRevoke: true,
      }),
    ).rejects.toMatchObject({ code: 'STEP_UP_REQUIRED' });
    await expect(
      o1.exec(
        o1.admin,
        'hr.offboarding.revoke_access',
        {
          employeeId: o1.emp5,
          confirmRevoke: true,
        },
        asMfa(o1.admin),
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    // Explicit workspace access revocation as MFA owner unlinks `user_id`, removes `tenant_member`, clears dept manager, and completes `access` tasks.
    const revokeRes = await o1.exec<HrOffboardingRevokeAccessResult>(
      o1.owner,
      'hr.offboarding.revoke_access',
      {
        employeeId: o1.emp5,
        confirmRevoke: true,
      },
      asMfa(o1.owner),
    );
    expect(revokeRes.revokedUserId).toBe(o1.staff5);
    expect(revokeRes.completedAccessTasks).toBeGreaterThanOrEqual(1);

    const [memberAfterRevoke, deptAfterRevoke] = await Promise.all([
      adminPool.query<{ c: string }>(
        `SELECT count(*)::text AS c FROM ludy_kernel.tenant_member WHERE org_id = $1 AND user_id = $2`,
        [o1.orgId, o1.staff5],
      ),
      adminPool.query<{ manager_user_id: string | null }>(
        `SELECT manager_user_id FROM ludy_hr.department WHERE org_id = $1 AND id = $2`,
        [o1.orgId, deptTemp],
      ),
    ]);
    expect(memberAfterRevoke.rows[0]?.c).toBe('0');
    expect(deptAfterRevoke.rows[0]?.manager_user_id).toBeNull();

    const terminated = await o1.exec<HrOffboardingCompleteTerminationResult>(
      o1.admin,
      'hr.offboarding.complete_termination',
      {
        employeeId: o1.emp5,
        endedOn: '2026-12-31',
        confirmTermination: true,
        revokeWorkspaceAccess: true,
      },
      asMfa(o1.admin),
    );
    expect(terminated.endedOn).toBe('2026-12-31');
    expect(terminated.revokedUserId).toBeNull();

    // Unlinked employee (`user_id = null`): neither `revoke_access` nor `complete_termination` may mark pending `access` tasks completed when no member was actually removed.
    const empNoLink = (
      await o1.exec<HrWritten>(
        o1.owner,
        'hr.payroll.employee.add',
        {
          displayName: 'Ngô Văn Chưa Gắn',
          employment: {
            effectiveFrom: '2024-01-01',
            contractType: 'indefinite',
            region: 'I',
            payBasis: 'monthly',
            baseWage: '12000000',
          },
        },
        asMfa(o1.owner),
      )
    ).employeeId as string;
    await o1.exec<HrOffboardingBootstrapResult>(o1.admin, 'hr.offboarding.bootstrap', {
      employeeId: empNoLink,
      endedOn: '2026-12-31',
    });
    const noLinkChecklist = await o1.query<HrOffboardingChecklistView>(o1.admin, 'hr.offboarding.checklist', {
      employeeId: empNoLink,
      endedOn: '2026-12-31',
    });
    for (const t of noLinkChecklist.tasks) {
      if (t.category !== 'access') {
        await o1.exec(o1.admin, 'hr.offboarding.task.update', { taskId: t.id, status: 'completed' });
      }
    }
    const noOpRevoke = await o1.exec<HrOffboardingRevokeAccessResult>(
      o1.owner,
      'hr.offboarding.revoke_access',
      { employeeId: empNoLink, confirmRevoke: true },
      asMfa(o1.owner),
    );
    expect(noOpRevoke.revokedUserId).toBeNull();
    expect(noOpRevoke.completedAccessTasks).toBe(0);

    const noLinkAfterRevoke = await o1.query<HrOffboardingChecklistView>(o1.admin, 'hr.offboarding.checklist', {
      employeeId: empNoLink,
      endedOn: '2026-12-31',
    });
    const noLinkAccessTask = noLinkAfterRevoke.tasks.find((t) => t.category === 'access')!;
    expect(noLinkAccessTask.status).toBe('pending');

    await expect(
      o1.exec(
        o1.owner,
        'hr.offboarding.complete_termination',
        {
          employeeId: empNoLink,
          endedOn: '2026-12-31',
          confirmTermination: true,
          revokeWorkspaceAccess: true,
        },
        asMfa(o1.owner),
      ),
    ).rejects.toMatchObject({ code: 'HR_OFFBOARDING_INCOMPLETE' });

    const noLinkTerminated = await o1.exec<HrOffboardingCompleteTerminationResult>(
      o1.admin,
      'hr.offboarding.complete_termination',
      {
        employeeId: empNoLink,
        endedOn: '2026-12-31',
        confirmTermination: true,
        revokeWorkspaceAccess: true,
        overrideNote: 'Nhân viên không có tài khoản nội bộ cần thu hồi thêm',
      },
      asMfa(o1.admin),
    );
    expect(noLinkTerminated.endedOn).toBe('2026-12-31');
    expect(noLinkTerminated.revokedUserId).toBeNull();
    const noLinkAfterTerm = await o1.query<HrOffboardingChecklistView>(o1.admin, 'hr.offboarding.checklist', {
      employeeId: empNoLink,
      endedOn: '2026-12-31',
    });
    expect(noLinkAfterTerm.tasks.find((t) => t.id === noLinkAccessTask.id)?.status).toBe('pending');

    // Linked `tenant_member` employee: `complete_termination` with `revokeWorkspaceAccess: true` removes membership AND auto-completes pending `access` tasks.
    const tempMember = await upsertIdentity(createDb(appPool), {
      issuer: 'hr8d',
      subject: `auto-revoke-${randomUUID().slice(0, 8)}`,
      email: `auto-revoke-${randomUUID().slice(0, 8)}@hr8d.test`,
      name: 'Bùi Thị Thu Hồi',
    });
    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')`,
      [o1.orgId, tempMember],
    );
    const empAutoRevoke = (
      await o1.exec<HrWritten>(
        o1.owner,
        'hr.payroll.employee.add',
        {
          displayName: 'Bùi Thị Thu Hồi',
          employment: {
            effectiveFrom: '2024-01-01',
            contractType: 'indefinite',
            region: 'I',
            payBasis: 'monthly',
            baseWage: '13000000',
          },
        },
        asMfa(o1.owner),
      )
    ).employeeId as string;
    await o1.exec(o1.owner, 'hr.payroll.employee.link_member', { employeeId: empAutoRevoke, userId: tempMember }, asMfa(o1.owner));
    await o1.exec<HrOffboardingBootstrapResult>(o1.admin, 'hr.offboarding.bootstrap', {
      employeeId: empAutoRevoke,
      endedOn: '2026-12-31',
    });
    const autoChecklist = await o1.query<HrOffboardingChecklistView>(o1.admin, 'hr.offboarding.checklist', {
      employeeId: empAutoRevoke,
      endedOn: '2026-12-31',
    });
    for (const t of autoChecklist.tasks) {
      if (t.category !== 'access') {
        await o1.exec(o1.admin, 'hr.offboarding.task.update', { taskId: t.id, status: 'completed' });
      }
    }
    const autoTerminated = await o1.exec<HrOffboardingCompleteTerminationResult>(
      o1.owner,
      'hr.offboarding.complete_termination',
      {
        employeeId: empAutoRevoke,
        endedOn: '2026-12-31',
        confirmTermination: true,
        revokeWorkspaceAccess: true,
      },
      asMfa(o1.owner),
    );
    expect(autoTerminated.revokedUserId).toBe(tempMember);
    const autoAfter = await o1.query<HrOffboardingChecklistView>(o1.admin, 'hr.offboarding.checklist', {
      employeeId: empAutoRevoke,
      endedOn: '2026-12-31',
    });
    expect(autoAfter.tasks.find((t) => t.category === 'access')?.status).toBe('completed');

    // Re-link staff5 on another active employee? No, let's check pulse using staff1..staff4 + managerL1 (5 active linked employees!).

    // =========================================================================
    // 2. Manager-Employee 1:1 OKR Check-in Notes + RBAC + Ly Tainted Draft
    // =========================================================================
    const okrObj = await o1.exec<HrOkrObjectiveMutationResult>(o1.admin, 'hr.okr.objective.create', {
      quarter: '2026-Q4',
      scope: 'individual',
      title: 'Tối ưu độ trễ API thanh toán xuống dưới 120ms',
      ownerEmployeeId: o1.emp1,
      activate: true,
    });
    await o1.exec(o1.admin, 'hr.okr.kr.add', {
      objectiveId: okrObj.objectiveId,
      title: 'Hoàn thành 8/10 hạng mục tối ưu truy vấn',
      metricType: 'number',
      targetValue: '10',
      currentValue: '8',
      unit: 'mục',
    });

    // L1 department manager (`managerL1` manages `deptA` containing `emp1`) authors a 1:1 note linked to OKR.
    const noteCreated = await o1.exec<HrOneOnOneWriteResult>(o1.managerL1, 'hr.one_on_one.create', {
      employeeId: o1.emp1,
      noteDate: '2026-12-01',
      quarter: '2026-Q4',
      okrObjectiveId: okrObj.objectiveId,
      summary: 'Đã hoàn thành 8/10 hạng mục tối ưu truy vấn, cần kiểm thử tải tuần tới.',
      actionItems: 'Chạy kịch bản tải 500 RPS trước thứ Năm.',
    });

    // Participant `staff1` (`emp1`) sees the note and can update `employeeReflection`, NOT `summary`.
    const staff1Notes = await o1.query<HrOneOnOneListResult>(o1.staff1, 'hr.one_on_one.list', {});
    expect(staff1Notes.notes.map((n) => n.id)).toContain(noteCreated.noteId);
    const seenNote = staff1Notes.notes.find((n) => n.id === noteCreated.noteId)!;
    expect(seenNote.okrObjectiveProgressPct).toBe('80');
    expect(seenNote.canEditSummary).toBe(false);
    expect(seenNote.canEditReflection).toBe(true);

    await expect(
      o1.exec(o1.staff1, 'hr.one_on_one.update', {
        noteId: noteCreated.noteId,
        summary: 'Nhân viên tự sửa tóm tắt của quản lý',
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    await o1.exec(o1.staff1, 'hr.one_on_one.update', {
      noteId: noteCreated.noteId,
      employeeReflection: 'Cần thêm môi trường staging riêng để đo tải chính xác.',
    });

    // Outsider peer `staff3` (in `deptB`) sees 0 notes of `emp1` and cannot create/update/audit notes for `emp1`.
    const outsiderNotes = await o1.query<HrOneOnOneListResult>(o1.staff3, 'hr.one_on_one.list', {
      employeeId: o1.emp1,
    });
    expect(outsiderNotes.notes).toEqual([]);
    await expect(
      o1.exec(o1.staff3, 'hr.one_on_one.create', {
        employeeId: o1.emp1,
        noteDate: '2026-12-01',
        summary: 'Ghi chú trái phép',
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(
      o1.exec(o1.staff3, 'hr.one_on_one.draft_audit', {
        employeeId: o1.emp1,
        okrObjectiveId: null,
        aiStatus: 'used',
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    // B2: Reassigning `deptA` manager from `managerL1` to `admin` immediately revokes `managerL1`'s read/write/AI access on `emp1`'s 1:1 notes.
    await o1.exec(o1.owner, 'hr.department.set_manager', { departmentId: o1.deptA, managerUserId: o1.admin });
    const formerMgrNotes = await o1.query<HrOneOnOneListResult>(o1.managerL1, 'hr.one_on_one.list', {
      employeeId: o1.emp1,
    });
    expect(formerMgrNotes.notes).toEqual([]);
    await expect(
      o1.exec(o1.managerL1, 'hr.one_on_one.update', {
        noteId: noteCreated.noteId,
        summary: 'Quản lý cũ không còn được sửa',
      }),
    ).rejects.toMatchObject({ code: 'HR_ONE_ON_ONE_NOT_FOUND' });
    await expect(
      o1.query<HrOneOnOneAiSource>(o1.managerL1, 'hr.one_on_one.ai_source', { employeeId: o1.emp1 }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    // Restore `managerL1` on `deptA` for subsequent tests.
    await o1.exec(o1.owner, 'hr.department.set_manager', { departmentId: o1.deptA, managerUserId: o1.managerL1 });

    // Ly 1:1 draft orchestration: AI-off fallback + AI-on pseudonymized draft (`P1`, zero employee or manager name leaked).
    const stage8dPorts = (callerId: string): HrStage8dPorts => ({
      readOneOnOneSource: (inp) => o1.query<HrOneOnOneAiSource>(callerId, 'hr.one_on_one.ai_source', inp),
      recordOneOnOneAudit: (inp) => o1.exec(callerId, 'hr.one_on_one.draft_audit', inp),
      readPulseSource: (inp) => o1.query<HrPulseThemeAiSource>(callerId, 'hr.pulse.survey.ai_source', inp),
      recordPulseAudit: (inp) => o1.exec(callerId, 'hr.pulse.survey.theme_audit', inp),
      isAiStopped: async () =>
        (await o1.query<{ aiStopped: boolean }>(callerId, 'hr.stage8d.ai_status', {})).aiStopped,
    });

    const aiOff = hrStage8dAi(null, new DraftBudget(), new DraftBudget());
    const draftOff = await draftOneOnOneSummary(
      aiOff,
      stage8dPorts(o1.managerL1),
      rt,
      o1.orgId,
      asUser(o1.managerL1),
      {
        employeeId: o1.emp1,
        okrObjectiveId: okrObj.objectiveId,
        quarter: '2026-Q4',
        lang: 'vi',
      },
    );
    expect(draftOff.status).toBe('off');
    expect(draftOff.tainted).toBe(true);
    expect(draftOff.summaryDraft).toContain('80%');

    let capturedForbidden: readonly string[] = [];
    const aiOn = hrStage8dAi(
      {
        hrOneOnOneSummary: async (inp, opts) => {
          capturedForbidden = opts?.forbidden ?? [];
          expect(JSON.stringify(inp)).not.toContain('Nguyễn Minh Khôi');
          expect(JSON.stringify(inp)).not.toContain('Lê Hoàng Nam');
          return {
            summaryDraft: 'P1 hoàn thành 8 trên 10 mục kết quả then chốt quý 2026-Q4 (tiến độ 80%).',
            actionItemsDraft: 'Hoàn tất kiểm thử tải cho 1 kết quả then chốt trong kỳ tới.',
            ai: { ok: true, reason: 'ok' },
          };
        },
        hrPulseSummary: async (inp) => ({
          summary: `Khảo sát có ${inp.responseCount} phản hồi ẩn danh với chỉ số eNPS ${inp.enpsScore}.`,
          themes: ['Phối hợp liên phòng ban tích cực', 'Cần nâng cấp tài liệu quy trình'],
          ai: { ok: true, reason: 'ok' },
        }),
      },
      new DraftBudget(),
      new DraftBudget(),
    );

    const draftUsed = await draftOneOnOneSummary(
      aiOn,
      stage8dPorts(o1.managerL1),
      rt,
      o1.orgId,
      asUser(o1.managerL1),
      {
        employeeId: o1.emp1,
        okrObjectiveId: okrObj.objectiveId,
        quarter: '2026-Q4',
        lang: 'vi',
      },
    );
    expect(draftUsed.status).toBe('used');
    expect(capturedForbidden).toContain('Nguyễn Minh Khôi');
    expect(capturedForbidden).toContain('Lê Hoàng Nam');
    expect(draftUsed.summaryDraft).toContain('P1');

    // =========================================================================
    // 3. Anonymous Pulse eNPS Surveys + Strict Closed >= 5 Privacy Lock + Ly Themes
    // =========================================================================
    // Expired survey refuses submissions (`HR_PULSE_SURVEY_EXPIRED`).
    const expiredSurvey = await o1.exec<HrPulseSurveyWriteResult>(o1.admin, 'hr.pulse.survey.create', {
      title: 'Khảo sát đã hết hạn',
      quarter: '2026-Q1',
      opensOn: '2026-01-01',
      closesOn: '2026-01-15',
      status: 'open',
    });
    await expect(
      o1.exec(o1.staff1, 'hr.self.pulse.submit', { surveyId: expiredSurvey.surveyId, score: 9 }),
    ).rejects.toMatchObject({ code: 'HR_PULSE_SURVEY_EXPIRED' });

    const survey = await o1.exec<HrPulseSurveyWriteResult>(o1.admin, 'hr.pulse.survey.create', {
      title: 'Khảo sát gắn kết Quý 4',
      quarter: '2026-Q4',
      closesOn: '2028-12-31',
      status: 'open',
    });

    // Unlinked admin cannot submit a pulse response (`HR_SELF_NOT_LINKED`).
    await expect(
      o1.exec(o1.admin, 'hr.self.pulse.submit', { surveyId: survey.surveyId, score: 10 }),
    ).rejects.toMatchObject({ code: 'HR_SELF_NOT_LINKED' });

    // Submit 4 responses (`staff1`, `staff2`, `staff3`, `staff4`): aggregate MUST stay locked (< 5)!
    await o1.exec<HrSelfPulseSubmitResult>(o1.staff1, 'hr.self.pulse.submit', {
      surveyId: survey.surveyId,
      score: 10,
      comment: 'Môi trường cởi mở và hỗ trợ nhanh',
    });
    // Duplicate submission by same employee is refused (`HR_PULSE_ALREADY_SUBMITTED`).
    await expect(
      o1.exec(o1.staff1, 'hr.self.pulse.submit', { surveyId: survey.surveyId, score: 9 }),
    ).rejects.toMatchObject({ code: 'HR_PULSE_ALREADY_SUBMITTED' });

    await o1.exec(o1.staff2, 'hr.self.pulse.submit', {
      surveyId: survey.surveyId,
      score: 9,
      comment: 'Quy trình duyệt phép trên điện thoại rất tiện',
    });
    await o1.exec(o1.staff3, 'hr.self.pulse.submit', {
      surveyId: survey.surveyId,
      score: 8,
      comment: 'Cần thêm buổi chia sẻ chuyên môn giữa các nhóm',
    });
    const fourthSub = await o1.exec<HrSelfPulseSubmitResult>(o1.staff4, 'hr.self.pulse.submit', {
      surveyId: survey.surveyId,
      score: 6,
      comment: 'Phòng họp đôi lúc thiếu lịch trống buổi chiều',
    });
    expect(fourthSub.responseCount).toBe(4);
    expect(fourthSub.privacyLocked).toBe(true);

    const lockedAgg = await o1.query<HrPulseAggregateView>(o1.admin, 'hr.pulse.survey.results', {
      surveyId: survey.surveyId,
    });
    expect(lockedAgg.responseCount).toBe(4);
    expect(lockedAgg.privacyLocked).toBe(true);
    expect(lockedAgg.enpsScore).toBeNull();
    expect(lockedAgg.averageScore).toBeNull();
    expect(lockedAgg.promotersCount).toBeNull();
    expect(lockedAgg.anonymizedComments).toEqual([]);

    // Ly pulse theme summary MUST short-circuit with `status: 'locked'` and 0 model calls when < 5 responses!
    let pulseAiCalled = false;
    const spyPulseAi = hrStage8dAi(
      {
        hrPulseSummary: async () => {
          pulseAiCalled = true;
          return { summary: 'should never run', themes: ['nope'], ai: { ok: true, reason: 'ok' } };
        },
      },
      new DraftBudget(),
      new DraftBudget(),
    );
    const lockedTheme = await summarizePulseSurveyThemes(
      spyPulseAi,
      stage8dPorts(o1.admin),
      rt,
      o1.orgId,
      asUser(o1.admin),
      { surveyId: survey.surveyId, lang: 'vi' },
    );
    expect(lockedTheme.status).toBe('locked');
    expect(lockedTheme.privacyLocked).toBe(true);
    expect(pulseAiCalled).toBe(false);

    // 5th respondent (`managerL1` via `empMgr`) reaches 5 responses, AND while `status = 'open'`,
    // aggregate MUST STILL stay locked (`privacyLocked: true`) to defeat sequential diffing (`N -> N+1`)!
    const fifthSub = await o1.exec<HrSelfPulseSubmitResult>(o1.managerL1, 'hr.self.pulse.submit', {
      surveyId: survey.surveyId,
      score: 9,
      comment: 'Đội ngũ gắn kết tốt trong mùa cao điểm cuối năm',
    });
    expect(fifthSub.responseCount).toBe(5);
    expect(fifthSub.privacyLocked).toBe(true);

    const openWithFiveAgg = await o1.query<HrPulseAggregateView>(o1.admin, 'hr.pulse.survey.results', {
      surveyId: survey.surveyId,
    });
    expect(openWithFiveAgg.responseCount).toBe(5);
    expect(openWithFiveAgg.privacyLocked).toBe(true);
    expect(openWithFiveAgg.enpsScore).toBeNull();
    expect(openWithFiveAgg.anonymizedComments).toEqual([]);

    const openWithFiveTheme = await summarizePulseSurveyThemes(
      spyPulseAi,
      stage8dPorts(o1.admin),
      rt,
      o1.orgId,
      asUser(o1.admin),
      { surveyId: survey.surveyId, lang: 'vi' },
    );
    expect(openWithFiveTheme.status).toBe('locked');
    expect(pulseAiCalled).toBe(false);

    // Close the survey: reopening is forbidden (`HR_PULSE_SURVEY_REOPEN_FORBIDDEN`), and aggregate + Ly themes now unlock!
    await o1.exec(o1.admin, 'hr.pulse.survey.set_status', {
      surveyId: survey.surveyId,
      status: 'closed',
    });
    await expect(
      o1.exec(o1.admin, 'hr.pulse.survey.set_status', {
        surveyId: survey.surveyId,
        status: 'open',
      }),
    ).rejects.toMatchObject({ code: 'HR_PULSE_SURVEY_REOPEN_FORBIDDEN' });

    const unlockedSurveys = await o1.query<HrPulseSurveyView[]>(o1.admin, 'hr.pulse.survey.list', {
      status: 'all',
    });
    const targetSurvey = unlockedSurveys.find((s) => s.id === survey.surveyId)!;
    expect(targetSurvey.aggregate.privacyLocked).toBe(false);
    expect(targetSurvey.aggregate.responseCount).toBe(5);
    // 3 promoters (10, 9, 9), 1 passive (8), 1 detractor (6) -> (3 - 1) / 5 * 100 = 40
    expect(targetSurvey.aggregate.promotersCount).toBe(3);
    expect(targetSurvey.aggregate.passivesCount).toBe(1);
    expect(targetSurvey.aggregate.detractorsCount).toBe(1);
    expect(targetSurvey.aggregate.enpsScore).toBe('40');
    expect(targetSurvey.aggregate.averageScore).toBe('8.4');
    expect(targetSurvey.aggregate.anonymizedComments).toHaveLength(5);
    // Ensure zero employee IDs or user IDs appear anywhere in aggregate payload, and audit_event has zero scores/comments!
    const serializedAgg = JSON.stringify(targetSurvey.aggregate);
    for (const sensitiveId of [o1.emp1, o1.emp2, o1.emp3, o1.emp4, o1.empMgr, o1.staff1, o1.staff2]) {
      expect(serializedAgg).not.toContain(sensitiveId);
    }

    const pulseAuditRows = await adminPool.query<{ outcome: string; detail: Record<string, unknown> }>(
      `SELECT outcome, detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'hr.self.pulse.submit'`,
      [o1.orgId],
    );
    expect(pulseAuditRows.rows.filter((r) => r.outcome === 'ok')).toHaveLength(5);
    expect(pulseAuditRows.rowCount).toBe(8);
    for (const r of pulseAuditRows.rows) {
      expect(JSON.stringify(r.detail)).not.toContain('score');
      expect(JSON.stringify(r.detail)).not.toContain('comment');
    }

    const selfSurveysAfter = await o1.query<HrSelfPulseSurveyView[]>(o1.staff1, 'hr.self.pulse.list', {});
    const closedSelfView = selfSurveysAfter.find((s) => s.id === survey.surveyId)!;
    expect(closedSelfView.hasSubmitted).toBe(true);
    expect(closedSelfView.privacyLocked).toBe(false);

    const unlockedTheme = await summarizePulseSurveyThemes(
      aiOn,
      stage8dPorts(o1.admin),
      rt,
      o1.orgId,
      asUser(o1.admin),
      { surveyId: survey.surveyId, lang: 'vi' },
    );
    expect(unlockedTheme.status).toBe('used');
    expect(unlockedTheme.themes).toHaveLength(2);

    // =========================================================================
    // 4. Direct SQL DELETE & Machinery Privilege Refusal (`42501`), Cross-Tenant & `le_scope` Isolation
    // =========================================================================
    const crossList = await o2.query<HrPulseSurveyView[]>(o2.admin, 'hr.pulse.survey.list', { status: 'all' });
    expect(crossList).toEqual([]);

    const rlsClient = await appPool.connect();
    try {
      for (const tbl of [
        'ludy_hr.offboarding_task',
        'ludy_hr.one_on_one_note',
        'ludy_hr.pulse_survey',
        'ludy_hr.pulse_participation',
        'ludy_hr.pulse_response',
        'ludy_hr.pulse_survey_secret',
      ]) {
        await rlsClient.query('BEGIN');
        await enterUser(rlsClient, o1.owner, o1.orgId);
        await expect(
          rlsClient.query(`DELETE FROM ${tbl} WHERE org_id = $1`, [o1.orgId]),
        ).rejects.toMatchObject({ code: '42501' });
        await rlsClient.query('ROLLBACK');
      }

      // Direct SQL SELECT on de-identified pulse machinery tables is strictly refused (`42501`) even for `owner` and `admin`.
      for (const who of [o1.owner, o1.admin]) {
        for (const tbl of [
          'ludy_hr.pulse_participation',
          'ludy_hr.pulse_response',
          'ludy_hr.pulse_survey_secret',
        ]) {
          await rlsClient.query('BEGIN');
          await enterUser(rlsClient, who, o1.orgId);
          await expect(
            rlsClient.query(`SELECT 1 FROM ${tbl} WHERE org_id = $1`, [o1.orgId]),
          ).rejects.toMatchObject({ code: '42501' });
          await rlsClient.query('ROLLBACK');
        }
      }

      // Self-employee raw SQL INSERT into `one_on_one_note` naming a non-manager peer (`staff3`) as `manager_member_id` is refused (`42501`).
      await rlsClient.query('BEGIN');
      await enterUser(rlsClient, o1.staff1, o1.orgId);
      await expect(
        rlsClient.query(
          `INSERT INTO ludy_hr.one_on_one_note (org_id, legal_entity_id, employee_id, manager_member_id, note_date, summary)
           VALUES ($1, $2, $3, $4, '2026-12-02', 'Tự gắn đồng nghiệp không phải quản lý')`,
          [o1.orgId, o1.defaultLeId, o1.emp1, o1.staff3],
        ),
      ).rejects.toMatchObject({ code: '42501' });
      await rlsClient.query('ROLLBACK');

      // Unlinked member & viewer read 0 rows across all 3 tenant-granted Stage 8D tables.
      for (const who of [o1.unlinked, o1.viewer]) {
        await rlsClient.query('BEGIN');
        await enterUser(rlsClient, who, o1.orgId);
        for (const tbl of [
          'ludy_hr.offboarding_task',
          'ludy_hr.one_on_one_note',
          'ludy_hr.pulse_survey',
        ]) {
          const res = await rlsClient.query(`SELECT id FROM ${tbl} WHERE org_id = $1`, [o1.orgId]);
          expect(res.rowCount, `${tbl} for ${who}`).toBe(0);
        }
        await rlsClient.query('ROLLBACK');
      }
    } finally {
      rlsClient.release();
    }

    // Narrowed `le_scope` on a second legal entity hides default entity's Stage 8D rows.
    const branchB = (
      await adminPool.query<{ id: string }>(
        `INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by)
         VALUES ($1, 'Chi nhánh Đà Nẵng', 'branch', $2) RETURNING id`,
        [o1.orgId, o1.owner],
      )
    ).rows[0]!.id;
    const leClient = await adminPool.connect();
    try {
      await leClient.query('BEGIN');
      await leClient.query(
        `SELECT ludy_kernel.ctx_write(jsonb_build_object(
          'v', 1, 'org', $1::uuid, 'actor', 'user', 'user', $2::uuid, 'role', 'admin', 'le_scope', jsonb_build_array($3::text), 'flags', '[]'::jsonb
        ))`,
        [o1.orgId, o1.admin, branchB],
      );
      await leClient.query('SET LOCAL ROLE ludy_tenant');
      for (const tbl of [
        'ludy_hr.offboarding_task',
        'ludy_hr.one_on_one_note',
        'ludy_hr.pulse_survey',
      ]) {
        const scoped = await leClient.query(`SELECT id FROM ${tbl} WHERE org_id = $1`, [o1.orgId]);
        expect(scoped.rowCount, `le_scope ${tbl}`).toBe(0);
      }
      await leClient.query('ROLLBACK');
    } finally {
      leClient.release();
    }

    // =========================================================================
    // 5. PDPL `hr.payroll.employee.erase` Scrub + `ludy_kernel.org_purge`
    // =========================================================================
    await o1.exec(o1.owner, 'hr.payroll.employee.end', { employeeId: o1.emp1, endedOn: '2026-12-31' });
    // Add an offboarding task with a note on emp1 so we verify employeeErase scrubs offboarding_task + 1:1!
    await o1.exec(o1.admin, 'hr.offboarding.task.add', {
      employeeId: o1.emp1,
      title: 'Thu hồi thẻ từ ra vào tòa nhà',
      category: 'other',
      note: 'Thẻ số 8899 của Khôi',
    });

    const erasePrep = await adminPool.connect();
    try {
      await erasePrep.query('BEGIN');
      await erasePrep.query('SET LOCAL session_replication_role = replica');
      await erasePrep.query(
        `UPDATE ludy_hr.payroll_employee
            SET ended_on = ((pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date - interval '10 years 1 day')::date
          WHERE org_id = $1 AND id = $2`,
        [o1.orgId, o1.emp1],
      );
      await erasePrep.query('COMMIT');
    } finally {
      erasePrep.release();
    }

    await o1.exec(o1.owner, 'hr.payroll.employee.erase', { employeeId: o1.emp1 }, asMfa(o1.owner));

    const [scrubbedOffb, scrubbed1on1] = await Promise.all([
      adminPool.query<{ status: string; note: string | null }>(
        `SELECT status, note FROM ludy_hr.offboarding_task WHERE org_id = $1 AND employee_id = $2`,
        [o1.orgId, o1.emp1],
      ),
      adminPool.query<{ summary: string; action_items: string | null; employee_reflection: string | null }>(
        `SELECT summary, action_items, employee_reflection FROM ludy_hr.one_on_one_note WHERE org_id = $1 AND employee_id = $2`,
        [o1.orgId, o1.emp1],
      ),
    ]);
    expect(scrubbedOffb.rows[0]).toEqual({ status: 'cancelled', note: null });
    expect(scrubbed1on1.rows[0]).toEqual({
      summary: '[erased]',
      action_items: null,
      employee_reflection: null,
    });

    // `ludy_kernel.org_purge` deletes all 6 Stage 8D tables cleanly without FK or delete-guard errors.
    const dayMs = 24 * 60 * 60 * 1000;
    const pClient = await adminPool.connect();
    try {
      await pClient.query('BEGIN');
      await pClient.query('SET LOCAL session_replication_role = replica');
      await pClient.query(`UPDATE ludy_kernel.tenant SET status = 'offboarding' WHERE org_id = $1`, [o1.orgId]);
      await pClient.query('COMMIT');
      await pClient.query(
        `INSERT INTO ludy_kernel.audit_event (org_id, occurred_at, actor_type, actor_id, command, command_id, outcome, input_sha256, detail)
         VALUES ($1, $2, 'user', $3, 'kernel.org.offboard', $4, 'ok', $5, '{}'),
                ($1, $6, 'system', NULL, 'kernel.org.export.record', $7, 'ok', $5, '{"format":"crove.org-export.v2","file_count":1}')`,
        [
          o1.orgId,
          new Date(Date.now() - 40 * dayMs),
          o1.owner,
          randomUUID(),
          '0'.repeat(64),
          new Date(Date.now() - 31 * dayMs),
          randomUUID(),
        ],
      );
    } finally {
      pClient.release();
    }

    const purged = await purgeOrg(workerRt, 30, { ref: o1.orgId, reason: 'Stage 8D cleanup' });
    expect(purged.kind).toBe('purged');

    for (const tbl of [
      'ludy_hr.offboarding_task',
      'ludy_hr.one_on_one_note',
      'ludy_hr.pulse_participation',
      'ludy_hr.pulse_response',
      'ludy_hr.pulse_survey_secret',
      'ludy_hr.pulse_survey',
    ]) {
      const left = (
        await adminPool.query<{ c: string }>(`SELECT count(*)::text AS c FROM ${tbl} WHERE org_id = $1`, [o1.orgId])
      ).rows[0]?.c;
      expect(left, tbl).toBe('0');
    }
  });
});
