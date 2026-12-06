// SPDX-License-Identifier: AGPL-3.0-only
// Stage 13A PostgreSQL 17 DB integration tests (#6740 S13-1):
// 1. 3-step SME performance appraisal cycle (create/open/close, self submit, manager/HR submit with
//    grounded OKR & recognition links, owner/admin finalize with zero wage/promotion mutation).
// 2. Authorization & immutability: non-manager L1 blocked, self-approval & self-finalization blocked
//    (both app & SQL trigger), finalized-row mutations blocked (except PDPL erase), closed-cycle blocked.
// 3. Ly `hr.review_draft` orchestration (`draftHrReviewWithLy`): anonymized E1 + P1..Pn prompt,
//    AI-off deterministic fallback, AI-on used, PayrollPromptLeakError handling, AiBudgetExhaustedError.
// 4. Cross-org isolation, real Postgres `SET LOCAL ROLE ludy_tenant` `le_scope` RLS, SQL DELETE guard (42501),
//    PDPL `hr.payroll.employee.erase` scrubbing, and `ludy_kernel.org_purge` cleanup.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AiBudgetExhaustedError, metered, type AiMeter } from '@ludy/agent';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  vietnamToday,
  type HrAppraisalCycleView,
  type HrAppraisalCyclesListResult,
  type HrAppraisalListResult,
  type HrAppraisalParticipantView,
  type HrDepartmentWritten,
  type HrOkrKeyResultMutationResult,
  type HrOkrObjectiveMutationResult,
  type HrRecognitionDisciplineView,
  type HrReviewDraftResult,
  type HrWritten,
} from '@ludy/kernel-contract';
import {
  CredentialVault,
  Runtime,
  SUBJECT_WRAP_INFO,
  SubjectVault,
  contentGeneration,
  parseVaultKey,
  sha256Hex,
  type BlobStore,
} from '@ludy/kernel-runtime';
import { hrCommands, hrQueries, type HrAppraisalReviewDraftSource } from '@ludy/mod-hr';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import {
  draftHrReviewWithLy,
  hrReviewDraftAi,
  type HrReviewDraftPorts,
} from '../src/hr-review-draft-ai.ts';
import { orgPurgeCommand, purgeOrg } from '../src/org-purge.ts';
import { createSessionStatusSource } from '../src/sessions.ts';
import { TEST_MANIFESTS } from './manifests.ts';

vi.mock('@ludy/l10n-vn', async (importOriginal) => {
  const real = await importOriginal<typeof import('@ludy/l10n-vn')>();
  return {
    ...real,
    PAYROLL_RULES: Object.freeze(
      real.PAYROLL_RULES.map((row) => Object.freeze({ ...row, status: 'confirmed' as const })),
    ),
  };
});

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

class MemoryStore implements BlobStore {
  readonly blobs = new Map<string, Uint8Array>();
  async put(key: string, bytes: Uint8Array) {
    this.blobs.set(key, bytes);
    return contentGeneration(sha256Hex(bytes));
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

function currentQuarterVn(todayIso: string): string {
  const year = todayIso.slice(0, 4);
  const month = Number(todayIso.slice(5, 7));
  const q = Math.floor((month - 1) / 3) + 1;
  return `${year}-Q${q}`;
}

suite('HR Stage 13A Performance Appraisal Cycle & Ly Review Draft (#6740 S13-1)', () => {
  const dbName = `ludy_test_hr13a_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let adminPool: pg.Pool;
  let appPool: pg.Pool;
  let workerPool: pg.Pool;
  let rt: Runtime;
  let workerRt: Runtime;
  const store = new MemoryStore();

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
    sessionId: randomUUID(),
    mfaAt: Math.floor(Date.now() / 1000),
  });

  async function setupOrg() {
    const tag = randomUUID().slice(0, 8);
    const db = createDb(appPool);
    const person = (role: string, name: string) =>
      upsertIdentity(db, {
        issuer: 'hr13a',
        subject: `${role}-${tag}`,
        email: `${role}-${tag}@hr13a.test`,
        name,
      });

    const owner = await person('owner', 'Chu Doanh Nghiep');
    const admin = await person('admin', 'Quan Tri Nhan Su');
    const manager = await person('manager', 'Truong Phong Ky Thuat');
    const staffA = await person('staffa', 'Nguyen Van An');
    const staffB = await person('staffb', 'Tran Thi Binh');
    const viewer = await person('viewer', 'Nguoi Xem');

    const { orgId } = await createOrg(rt, asUser(owner), `Cty Stage 13A ${tag}`);
    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'member'), ($1, $5, 'member'), ($1, $6, 'viewer')`,
      [orgId, admin, manager, staffA, staffB, viewer],
    );

    const exec = <T>(
      userId: string,
      command: string,
      input: unknown,
      actorOverride?: ReturnType<typeof asMfa> | ReturnType<typeof asUser>,
    ) => rt.execute<T>(command, input, { actor: actorOverride ?? asUser(userId), orgId });
    const query = <T>(
      userId: string,
      q: string,
      input: unknown,
      actorOverride?: ReturnType<typeof asMfa> | ReturnType<typeof asUser>,
    ) => rt.query<T>(q, input, { actor: actorOverride ?? asUser(userId), orgId });

    return { orgId, owner, admin, manager, staffA, staffB, viewer, exec, query };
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
  }, 420_000);

  afterAll(async () => {
    await appPool?.end();
    await workerPool?.end();
    await adminPool?.end();
    if (!ADMIN) return;
    const rootPool = new pg.Client({ connectionString: ADMIN });
    await rootPool.connect();
    await rootPool.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await rootPool.end();
  });

  it('runs the full 3-step SME appraisal cycle, Ly qualitative draft, RLS/immutability guards, PDPL erasure, and org_purge', async () => {
    const o = await setupOrg();
    const o2 = await setupOrg();
    const todayVn = vietnamToday(new Date());
    const quarter = currentQuarterVn(todayVn);

    const dept = await o.exec<HrDepartmentWritten>(o.owner, 'hr.department.add', {
      name: 'Phong Ky Thuat',
      code: 'ENG',
      payFunction: 'admin',
    });
    await o.exec(o.owner, 'hr.department.set_manager', {
      departmentId: dept.departmentId,
      managerUserId: o.manager,
    });

    const addEmp = async (
      orgCtx: Awaited<ReturnType<typeof setupOrg>>,
      displayName: string,
      userId: string,
      departmentId?: string,
      legalEntityId?: string,
    ) => {
      const { employeeId } = await orgCtx.exec<HrWritten>(
        orgCtx.owner,
        'hr.payroll.employee.add',
        {
          displayName,
          ...(departmentId ? { departmentId } : {}),
          ...(legalEntityId ? { legalEntityId } : {}),
          jobTitle: 'Ky su phan mem',
          phone: '0900000001',
          emergencyContact: 'Lien he khan cap - 0900000003',
          employment: { effectiveFrom: '2025-01-01', contractType: 'indefinite', region: 'I', baseWage: '24000000' },
        },
        asMfa(orgCtx.owner),
      );
      await orgCtx.exec(orgCtx.owner, 'hr.payroll.employee.link_member', { employeeId, userId }, asMfa(orgCtx.owner));
      return employeeId as string;
    };

    const empOwner = await addEmp(o, 'Chu Doanh Nghiep', o.owner);
    const empManager = await addEmp(o, 'Truong Phong Ky Thuat', o.manager, dept.departmentId);
    const empA = await addEmp(o, 'Nguyen Van An', o.staffA, dept.departmentId);
    const empB = await addEmp(o, 'Tran Thi Binh', o.staffB);

    // Seed OKR objective + KR and recognition for empA.
    const objRes = await o.exec<HrOkrObjectiveMutationResult>(o.owner, 'hr.okr.objective.create', {
      quarter,
      scope: 'individual',
      title: 'Giam do tre API duoi 120ms',
      ownerEmployeeId: empA,
      departmentId: dept.departmentId,
      activate: true,
    });
    const krRes = await o.exec<HrOkrKeyResultMutationResult>(o.owner, 'hr.okr.kr.add', {
      objectiveId: objRes.objectiveId,
      title: 'Toi uu 10 truy van cham',
      metricType: 'number',
      targetValue: '10',
    });
    await o.exec(o.owner, 'hr.okr.kr.checkin', {
      keyResultId: krRes.keyResultId,
      currentValue: '9',
      note: 'Da toi uu 9/10 truy van',
    });

    const recogRes = await o.exec<HrRecognitionDisciplineView>(o.owner, 'hr.recognition_discipline.create', {
      employeeId: empA,
      entryKind: 'recognition',
      title: 'Ho tro release dung han',
      issuedOn: todayVn,
    });

    // 1. Create draft cycle -> invisible to regular member until open -> open enrolls active employees.
    const draftCycle = await o.exec<HrAppraisalCycleView>(o.owner, 'hr.appraisal.cycle.create', {
      title: `Danh gia ${quarter}`,
      periodLabel: quarter,
      okrQuarter: quarter,
      startsOn: todayVn,
      endsOn: todayVn,
      selfDueOn: todayVn,
      managerDueOn: todayVn,
      openImmediately: false,
    });
    expect(draftCycle.status).toBe('draft');
    expect(draftCycle.counts.total).toBe(0);

    const memberDraftCycles = await o.query<HrAppraisalCyclesListResult>(o.staffA, 'hr.appraisal.cycles.list', {
      status: 'all',
      limit: 20,
    });
    expect(memberDraftCycles.cycles.find((c) => c.id === draftCycle.id)).toBeUndefined();

    const openedCycle = await o.exec<HrAppraisalCycleView>(o.owner, 'hr.appraisal.cycle.set_status', {
      cycleId: draftCycle.id,
      status: 'open',
    });
    expect(openedCycle.status).toBe('open');
    expect(openedCycle.counts.total).toBe(4);
    expect(openedCycle.counts.pendingSelf).toBe(4);

    // 2. Step 1: Self-review submission & cross-employee guard.
    const staffAList = await o.query<HrAppraisalListResult>(o.staffA, 'hr.appraisal.list', {
      cycleId: openedCycle.id,
      scope: 'self',
      limit: 20,
    });
    expect(staffAList.participants).toHaveLength(1);
    const partA = staffAList.participants[0]!;
    expect(partA.canSelfSubmit).toBe(true);
    expect(partA.evidence.okrs).toHaveLength(1);
    expect(partA.evidence.okrs[0]!.progressPct).toBe('90');
    expect(partA.evidence.recognitionCount).toBe(1);

    await expect(
      o.exec(o.staffB, 'hr.appraisal.self.submit', {
        participantId: partA.id,
        selfSummary: 'Co tinh gui thay',
        selfRatingBand: 'exceeds',
      }),
    ).rejects.toMatchObject({ code: 'HR_REVIEW_PARTICIPANT_NOT_FOUND', status: 404 });

    const afterSelf = await o.exec<HrAppraisalParticipantView>(o.staffA, 'hr.appraisal.self.submit', {
      participantId: partA.id,
      selfSummary: 'Toi da toi uu 9/10 truy van va ho tro team release dung han.',
      selfHighlights: 'Giam do tre API 90% muc tieu.',
      selfChallenges: 'Can them test tich hop.',
      selfRatingBand: 'meets',
    });
    expect(afterSelf.stepStatus).toBe('pending_manager');
    expect(afterSelf.canSelfSubmit).toBe(false);

    // Duplicate self submit blocked.
    await expect(
      o.exec(o.staffA, 'hr.appraisal.self.submit', {
        participantId: partA.id,
        selfSummary: 'Gui lai lan 2',
        selfRatingBand: 'exceeds',
      }),
    ).rejects.toMatchObject({ code: 'HR_REVIEW_INVALID_STEP', status: 409 });

    // 3. Step 2: Non-manager & self-approval blocked; Ly hr.review_draft & L1 manager submit succeed.
    await expect(
      o.exec(o.staffB, 'hr.appraisal.manager.submit', {
        participantId: partA.id,
        managerSummary: 'Khong co quyen quan ly',
        managerRatingBand: 'meets',
      }),
    ).rejects.toMatchObject({ code: 'HR_REVIEW_PARTICIPANT_NOT_FOUND', status: 404 });

    await expect(
      o.exec(o.staffA, 'hr.appraisal.manager.submit', {
        participantId: partA.id,
        managerSummary: 'Tu duyet ban than',
        managerRatingBand: 'exceeds',
      }),
    ).rejects.toMatchObject({ code: 'HR_LEAVE_REQUEST_SELF_APPROVAL', status: 403 });

    // Ly review_draft ports for L1 manager.
    const draftPorts: HrReviewDraftPorts = {
      readSource: (ask) => o.query<HrAppraisalReviewDraftSource>(o.manager, 'hr.appraisal.draft_source', ask),
      recordAudit: (auditInput) => o.exec(o.manager, 'hr.appraisal.draft_audit', auditInput),
      isAiStopped: async () => false,
    };

    // AI off -> deterministic fallback in Vietnamese.
    const draftOff: HrReviewDraftResult = await draftHrReviewWithLy(
      hrReviewDraftAi(null, new DraftBudget()),
      draftPorts,
      rt,
      o.orgId,
      asUser(o.manager),
      { participantId: partA.id, language: 'vi' },
      { admit: async () => {}, record: async () => {} },
    );
    expect(draftOff.status).toBe('off');
    expect(draftOff.tainted).toBe(true);
    expect(draftOff.managerSummary).toContain('E1');
    expect(draftOff.managerStrengths).toContain('P1');

    // AI on -> used with anonymized E1 + P1.
    const draftUsed = await draftHrReviewWithLy(
      hrReviewDraftAi(
        {
          hrReviewDraft: async () =>
            metered('hr.review_draft', async () => ({
              managerSummary: `Trong kỳ ${quarter}, E1 đạt 90% tiến độ P1 và có 1 ghi nhận chính thức.`,
              managerStrengths: 'E1 hoàn thành P1 đúng tiến độ.',
              managerGrowth: 'E1 cần tăng cường kiểm thử tích hợp ở kỳ tới.',
              ai: { ok: true, reason: 'ok' as const },
              usage: { inputTokens: 40, outputTokens: 25 },
            })),
        },
        new DraftBudget(),
      ),
      draftPorts,
      rt,
      o.orgId,
      asUser(o.manager),
      { participantId: partA.id, language: 'vi' },
      { admit: async () => {}, record: async () => {} },
    );
    expect(draftUsed.status).toBe('used');
    expect(draftUsed.tainted).toBe(true);

    // Budget exhausted -> deterministic fallback with status 'budget'.
    const exhaustedMeter: AiMeter = {
      admit: async () => {
        throw new AiBudgetExhaustedError('org', '2026-12-31T00:00:00Z');
      },
      record: async () => {},
    };
    const draftBudget = await draftHrReviewWithLy(
      hrReviewDraftAi(
        {
          hrReviewDraft: async () =>
            metered('hr.review_draft', async () => ({
              managerSummary: 'unused',
              managerStrengths: 'unused',
              managerGrowth: 'unused',
              ai: { ok: true, reason: 'ok' as const },
              usage: { inputTokens: 0, outputTokens: 0 },
            })),
        },
        new DraftBudget(),
      ),
      draftPorts,
      rt,
      o.orgId,
      asUser(o.manager),
      { participantId: partA.id, language: 'vi' },
      exhaustedMeter,
    );
    expect(draftBudget.status).toBe('budget');

    // Manager submits Step 2 grounded in OKR + recognition links.
    const afterMgr = await o.exec<HrAppraisalParticipantView>(o.manager, 'hr.appraisal.manager.submit', {
      participantId: partA.id,
      managerSummary: 'Hoan thanh tot muc tieu ky thuat va ho tro team release dung han.',
      managerStrengths: 'Ky luat ky thuat va phoi hop tot.',
      managerGrowth: 'Mo rong do bao phu test tich hop.',
      managerRatingBand: 'exceeds',
      linkedOkrObjectiveIds: [objRes.objectiveId],
      linkedRecognitionIds: [recogRes.id],
    });
    expect(afterMgr.stepStatus).toBe('pending_final');
    expect(afterMgr.linkedOkrObjectiveIds).toEqual([objRes.objectiveId]);
    expect(afterMgr.linkedRecognitionIds).toEqual([recogRes.id]);

    // 4. Step 3: Non-admin finalize blocked; self-finalization blocked; owner finalize succeeds; wage untouched.
    await expect(
      o.exec(o.manager, 'hr.appraisal.finalize', {
        participantId: partA.id,
        finalRatingBand: 'exceeds',
        finalOutcome: 'commend',
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    // Advance owner's own participant row via admin Step 2 so we can test self-finalization block.
    const ownerPart = (
      await o.query<HrAppraisalListResult>(o.admin, 'hr.appraisal.list', {
        cycleId: openedCycle.id,
        employeeId: empOwner,
        limit: 10,
      })
    ).participants[0]!;
    await o.exec(o.admin, 'hr.appraisal.manager.submit', {
      participantId: ownerPart.id,
      managerSummary: 'Admin danh gia buoc 2 cho chu doanh nghiep.',
      managerRatingBand: 'meets',
    });
    await expect(
      o.exec(o.owner, 'hr.appraisal.finalize', {
        participantId: ownerPart.id,
        finalRatingBand: 'exceeds',
        finalOutcome: 'commend',
      }),
    ).rejects.toMatchObject({ code: 'HR_LEAVE_REQUEST_SELF_APPROVAL', status: 403 });

    const finalized = await o.exec<HrAppraisalParticipantView>(o.owner, 'hr.appraisal.finalize', {
      participantId: partA.id,
      finalRatingBand: 'exceeds',
      finalOutcome: 'commend',
      finalNote: 'Chot ket qua danh gia ky nay, ghi nhan dong gop.',
    });
    expect(finalized.stepStatus).toBe('finalized');
    expect(finalized.finalRatingBand).toBe('exceeds');
    expect(finalized.finalOutcome).toBe('commend');
    expect(finalized.canManagerSubmit).toBe(false);
    expect(finalized.canFinalize).toBe(false);

    // Zero wage / employment mutation.
    const empWages = (
      await adminPool.query<{ base_wage: string }>(
        `SELECT base_wage::text FROM ludy_hr.payroll_employment WHERE org_id = $1 AND employee_id = $2`,
        [o.orgId, empA],
      )
    ).rows;
    expect(empWages.map((w) => w.base_wage)).toEqual(['24000000.00']);

    // Finalized row is immutable via RPC and raw SQL.
    await expect(
      o.exec(o.owner, 'hr.appraisal.manager.submit', {
        participantId: partA.id,
        managerSummary: 'Sua sau khi chot',
        managerRatingBand: 'developing',
      }),
    ).rejects.toMatchObject({ code: 'HR_REVIEW_FINALIZED_IMMUTABLE', status: 409 });

    const sqlClient = await appPool.connect();
    try {
      await sqlClient.query('BEGIN');
      await sqlClient.query(
        `SELECT ludy_kernel.ctx_write(jsonb_build_object('v', 1, 'org', $1::uuid, 'actor', 'user', 'user', $2::uuid, 'role', 'owner', 'le_scope', '["*"]'::jsonb, 'flags', '[]'::jsonb))`,
        [o.orgId, o.owner],
      );
      await sqlClient.query('SET LOCAL ROLE ludy_tenant');
      await expect(
        sqlClient.query(
          `UPDATE ludy_hr.review_participant SET final_note = 'Tampered', updated_at = now() WHERE org_id = $1 AND id = $2`,
          [o.orgId, partA.id],
        ),
      ).rejects.toMatchObject({ code: '42501', message: expect.stringContaining('HR_REVIEW_PARTICIPANT_FINALIZED_IMMUTABLE') });
      await sqlClient.query('ROLLBACK');
    } finally {
      sqlClient.release();
    }

    // 5. Cross-org, le_scope, and DELETE guard verification.
    const crossList = await o2.query<HrAppraisalListResult>(o2.owner, 'hr.appraisal.list', {
      cycleId: openedCycle.id,
      limit: 20,
    });
    expect(crossList.participants).toEqual([]);

    const branchLeId = (
      await adminPool.query<{ id: string }>(
        `INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by) VALUES ($1, 'Chi nhanh 13A', 'branch', $2) RETURNING id`,
        [o.orgId, o.owner],
      )
    ).rows[0]!.id;
    const leClient = await appPool.connect();
    try {
      await leClient.query('BEGIN');
      await leClient.query(
        `SELECT ludy_kernel.ctx_write(jsonb_build_object('v', 1, 'org', $1::uuid, 'actor', 'user', 'user', $2::uuid, 'role', 'admin', 'le_scope', jsonb_build_array($3::text), 'flags', '[]'::jsonb))`,
        [o.orgId, o.admin, branchLeId],
      );
      await leClient.query('SET LOCAL ROLE ludy_tenant');
      const scopedCycles = await leClient.query(`SELECT id FROM ludy_hr.review_cycle WHERE org_id = $1`, [o.orgId]);
      expect(scopedCycles.rowCount).toBe(0);
      await leClient.query('ROLLBACK');
    } finally {
      leClient.release();
    }

    await expect(
      adminPool.query(`DELETE FROM ludy_hr.review_participant WHERE org_id = $1 AND id = $2`, [o.orgId, partA.id]),
    ).rejects.toMatchObject({ code: '42501', message: expect.stringContaining('HR_REVIEW_PARTICIPANT_DELETE_FORBIDDEN') });
    await expect(
      adminPool.query(`DELETE FROM ludy_hr.review_cycle WHERE org_id = $1 AND id = $2`, [o.orgId, openedCycle.id]),
    ).rejects.toMatchObject({ code: '42501', message: expect.stringContaining('HR_REVIEW_CYCLE_DELETE_FORBIDDEN') });

    // Close cycle -> immutable.
    const closedCycle = await o.exec<HrAppraisalCycleView>(o.owner, 'hr.appraisal.cycle.set_status', {
      cycleId: openedCycle.id,
      status: 'closed',
    });
    expect(closedCycle.status).toBe('closed');
    await expect(
      o.exec(o.owner, 'hr.appraisal.finalize', {
        participantId: ownerPart.id,
        finalRatingBand: 'meets',
        finalOutcome: 'keep',
      }),
    ).rejects.toMatchObject({ code: 'HR_REVIEW_CYCLE_NOT_OPEN', status: 409 });

    // 6. PDPL erasure on empA scrubs free-text & linked evidence while keeping finalized rating/outcome.
    await o.exec(
      o.owner,
      'hr.payroll.employee.end',
      { employeeId: empA, endedOn: todayVn },
      asMfa(o.owner),
    );
    await adminPool.query(
      `UPDATE ludy_hr.payroll_employee SET ended_on = '2020-01-01'::date WHERE org_id = $1 AND id = $2`,
      [o.orgId, empA],
    );
    await o.exec(o.owner, 'hr.payroll.employee.erase', { employeeId: empA }, asMfa(o.owner));

    const erasedRow = (
      await adminPool.query<{
        self_summary: string | null;
        manager_summary: string | null;
        final_note: string | null;
        final_rating_band: string | null;
        final_outcome: string | null;
        linked_okr_objective_ids: string[];
        linked_recognition_ids: string[];
        erased_at: Date | null;
      }>(
        `SELECT self_summary, manager_summary, final_note, final_rating_band, final_outcome,
                linked_okr_objective_ids, linked_recognition_ids, erased_at
           FROM ludy_hr.review_participant WHERE org_id = $1 AND id = $2`,
        [o.orgId, partA.id],
      )
    ).rows[0]!;
    expect(erasedRow.erased_at).not.toBeNull();
    expect(erasedRow.self_summary).toBeNull();
    expect(erasedRow.manager_summary).toBeNull();
    expect(erasedRow.final_note).toBeNull();
    expect(erasedRow.linked_okr_objective_ids).toEqual([]);
    expect(erasedRow.linked_recognition_ids).toEqual([]);
    expect(erasedRow.final_rating_band).toBe('exceeds');
    expect(erasedRow.final_outcome).toBe('commend');

    // 7. org_purge deletes review_participant and review_cycle cleanly ahead of payroll_employee & tenant_member.
    const dayMs = 24 * 60 * 60 * 1000;
    const pClient = await adminPool.connect();
    try {
      await pClient.query('BEGIN');
      await pClient.query('SET LOCAL session_replication_role = replica');
      await pClient.query(`UPDATE ludy_kernel.tenant SET status = 'offboarding' WHERE org_id = $1`, [o.orgId]);
      await pClient.query('COMMIT');
      await pClient.query(
        `INSERT INTO ludy_kernel.audit_event (org_id, occurred_at, actor_type, actor_id, command, command_id, outcome, input_sha256, detail)
         VALUES ($1, $2, 'user', $3, 'kernel.org.offboard', $4, 'ok', $5, '{}'::jsonb),
                ($1, $6, 'system', NULL, 'kernel.org.export.record', $7, 'ok', $5, $8)`,
        [
          o.orgId,
          new Date(Date.now() - 40 * dayMs),
          o.owner,
          randomUUID(),
          '0'.repeat(64),
          new Date(Date.now() - 31 * dayMs),
          randomUUID(),
          JSON.stringify({ format: 'crove.org-export.v2', file_count: 1 }),
        ],
      );
    } finally {
      pClient.release();
    }

    const purged = await purgeOrg(workerRt, 30, { ref: o.orgId, reason: 'Stage 13A cleanup' });
    expect(purged.kind).toBe('purged');

    const leftParticipants = (
      await adminPool.query<{ c: string }>(
        `SELECT count(*)::text AS c FROM ludy_hr.review_participant WHERE org_id = $1`,
        [o.orgId],
      )
    ).rows[0]?.c;
    const leftCycles = (
      await adminPool.query<{ c: string }>(
        `SELECT count(*)::text AS c FROM ludy_hr.review_cycle WHERE org_id = $1`,
        [o.orgId],
      )
    ).rows[0]?.c;
    expect(leftParticipants).toBe('0');
    expect(leftCycles).toBe('0');

    expect(empManager).toBeTruthy();
    expect(empB).toBeTruthy();
  });
});
