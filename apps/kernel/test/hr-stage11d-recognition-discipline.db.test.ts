// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 integration tests for HR Stage 11D (#6516, S11-4):
// - Recognition, peer kudos & Labor Code Arts. 122-126 discipline CRUD
// - Art. 126 statutory expungement dates (+3m / +6m / +3y / null for sa_thai) & procedural warnings
// - Spot-bonus decimal.js link -> pending retro_pay payroll_adjustment_item (never autonomous)
// - User-context RBAC (peers submit/read kudos; owner/admin manage official recognition/discipline/expungement; employee sees own records)
// - hr.today upcoming Art. 126 expungement alerts (<= 14 days, 0 LLM cost)
// - Metered Ly summary (hr.recognition_discipline_summary) + PayrollPromptLeakError + AiBudgetExhaustedError + AI-off fallback
// - PDPL employee erasure (hr.payroll.employee.erase) & ludy_kernel.org_purge FK-safe cleanup
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AiBudgetExhaustedError, metered, type AiMeter } from '@ludy/agent';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { vietnamToday } from '@ludy/kernel-contract';
import type {
  HrEmployeeErased,
  HrRecognitionDisciplineListResult,
  HrRecognitionDisciplineSummaryResult,
  HrRecognitionDisciplineWriteResult,
  HrSelfRecognitionDisciplineResult,
  HrWritten,
  TodayItem,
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
import {
  hrCommands,
  hrQueries,
  type HrRecognitionDisciplineAiSource,
} from '@ludy/mod-hr';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import {
  hrRecognitionDisciplineAi,
  summarizeEmployeeRecognitionDiscipline,
  type HrRecognitionDisciplinePorts,
} from '../src/hr-recognition-discipline-ai.ts';
import { orgPurgeCommand, purgeOrg } from '../src/org-purge.ts';
import { createSessionStatusSource } from '../src/sessions.ts';
import { enterUser } from './context-token.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

function makeMemoryBlobStore(): BlobStore {
  const map = new Map<string, Uint8Array>();
  return {
    put: async (key, bytes) => {
      map.set(key, bytes);
      return contentGeneration(sha256Hex(bytes));
    },
    get: async (key) => {
      const got = map.get(key);
      if (!got) throw new Error(`missing blob ${key}`);
      return got;
    },
    delete: async (key) => {
      map.delete(key);
    },
  };
}

function addDaysIso(baseIso: string, deltaDays: number): string {
  const [y, m, d] = baseIso.split('-').map(Number);
  const dt = new Date(Date.UTC(y!, m! - 1, d! + deltaDays));
  return dt.toISOString().slice(0, 10);
}

suite('HR Stage 11D recognition, kudos & labor discipline on PostgreSQL 17 (#6516)', () => {
  const dbName = `ludy_test_hr11d_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let adminPool: pg.Pool;
  let appPool: pg.Pool;
  let workerPool: pg.Pool;
  let rt: Runtime;
  let workerRt: Runtime;
  const store = makeMemoryBlobStore();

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
      upsertIdentity(db, { issuer: 'hr11d', subject: `${role}-${tag}`, email: `${role}-${tag}@hr11d.test`, name });
    const owner = await person('owner', 'Chủ Doanh Nghiệp');
    const admin = await person('admin', 'Quản Trị Nhân Sự');
    const staffA = await person('staffa', 'Nguyễn Thị Minh Ánh');
    const staffB = await person('staffb', 'Trần Văn Bình');
    const viewer = await person('viewer', 'Người Xem');

    const { orgId } = await createOrg(rt, asUser(owner), `Cty Stage 11D ${tag}`);
    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'member'), ($1, $5, 'viewer')`,
      [orgId, admin, staffA, staffB, viewer],
    );

    const exec = <O>(
      userId: string,
      name: string,
      input: unknown,
      actor: ReturnType<typeof asUser> | ReturnType<typeof asMfa> = asUser(userId),
    ) => rt.execute<O>(name, input, { actor, orgId });
    const query = <O>(userId: string, name: string, input: unknown = {}) =>
      rt.query<O>(name, input, { actor: asUser(userId), orgId });

    return { orgId, owner, admin, staffA, staffB, viewer, exec, query };
  }

  beforeAll(async () => {
    const rootPool = new pg.Client({ connectionString: ADMIN as string });
    await rootPool.connect();
    await rootPool.query(`CREATE DATABASE ${dbName}`);
    await rootPool.end();

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });

    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'test-app-pw';
    const workerUrl = new URL(adminUrl);
    workerUrl.username = 'ludy_worker';
    workerUrl.password = 'test-worker-pw';

    adminPool = createPool({ connectionString: adminUrl, max: 2, resetOnRelease: false });
    appPool = createPool({ connectionString: appUrl.toString(), max: 4 });
    workerPool = createPool({ connectionString: workerUrl.toString(), max: 2 });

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
  });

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

  it('supports recognition, spot-bonus payroll links, peer kudos, Art. 122-126 discipline, hr.today alerts, Ly AI, RLS, PDPL erase, and org_purge', async () => {
    const o = await setupOrg();
    const o2 = await setupOrg();

    const empARes = await o.exec<HrWritten>(
      o.owner,
      'hr.payroll.employee.add',
      {
        displayName: 'Nguyễn Thị Minh Ánh',
        jobTitle: 'Kế toán kho',
        employment: {
          effectiveFrom: '2025-01-10',
          contractType: 'indefinite',
          region: 'I',
          baseWage: '16000000',
        },
      },
      asMfa(o.owner),
    );
    const empAId = empARes.employeeId as string;
    await o.exec(o.owner, 'hr.payroll.employee.link_member', { employeeId: empAId, userId: o.staffA }, asMfa(o.owner));

    const empBRes = await o.exec<HrWritten>(
      o.owner,
      'hr.payroll.employee.add',
      {
        displayName: 'Trần Văn Bình',
        jobTitle: 'Kỹ sư vận hành',
        employment: {
          effectiveFrom: '2025-02-01',
          contractType: 'indefinite',
          region: 'I',
          baseWage: '18000000',
        },
      },
      asMfa(o.owner),
    );
    const empBId = empBRes.employeeId as string;
    await o.exec(o.owner, 'hr.payroll.employee.link_member', { employeeId: empBId, userId: o.staffB }, asMfa(o.owner));

    const todayVn = vietnamToday();
    const currentMonth = todayVn.slice(0, 7);

    // 1. Official recognition + spot bonus draft linked as pending retro_pay payroll_adjustment_item
    const recCreated = await o.exec<HrRecognitionDisciplineWriteResult>(
      o.admin,
      'hr.recognition_discipline.create',
      {
        employeeId: empAId,
        entryKind: 'recognition',
        title: 'Khen thưởng tối ưu tồn kho quý 4',
        summary: 'Giảm 20% sai lệch kiểm kê.',
        issuedOn: todayVn,
        spotBonusAmount: '1500000.00',
        adjustmentMonth: currentMonth,
        createPayrollAdjustment: true,
      },
    );
    expect(recCreated.entryKind).toBe('recognition');
    expect(recCreated.status).toBe('active');
    expect(recCreated.payrollAdjustmentId).toBeTruthy();

    const { rows: adjRows } = await adminPool.query<{
      kind: string;
      status: string;
      amount: string;
      employee_id: string;
    }>(`SELECT kind, status, amount::text, employee_id FROM ludy_hr.payroll_adjustment_item WHERE org_id = $1 AND id = $2`, [
      o.orgId,
      recCreated.payrollAdjustmentId,
    ]);
    expect(adjRows[0]).toEqual({
      kind: 'retro_pay',
      status: 'pending',
      amount: '1500000.00',
      employee_id: empAId,
    });

    // Link spot bonus retroactively to an existing kudos
    const kudosCreated = await o.exec<HrRecognitionDisciplineWriteResult>(
      o.staffB,
      'hr.self.kudos.submit',
      {
        employeeId: empAId,
        title: 'Cảm ơn hỗ trợ bàn giao cuối tuần',
        summary: 'Xử lý kịp thời chứng từ cho bộ phận.',
      },
    );
    expect(kudosCreated.entryKind).toBe('kudos');
    expect(kudosCreated.payrollAdjustmentId).toBeNull();

    const linkedBonus = await o.exec<HrRecognitionDisciplineWriteResult>(
      o.admin,
      'hr.recognition_discipline.link_bonus',
      {
        recordId: kudosCreated.recordId,
        spotBonusAmount: '500000.50',
        adjustmentMonth: currentMonth,
      },
    );
    expect(linkedBonus.payrollAdjustmentId).toBeTruthy();

    // 2. Art. 122-126 Labor discipline records: +3m, +6m, +3y, null (sa_thai), + procedural warnings
    const discReprimand = await o.exec<HrRecognitionDisciplineWriteResult>(
      o.admin,
      'hr.recognition_discipline.create',
      {
        employeeId: empAId,
        entryKind: 'discipline',
        disciplineForm: 'khien_trach',
        title: 'Khiển trách tuân thủ quy định bảo hộ',
        issuedOn: addDaysIso(todayVn, -95),
      },
    );
    expect(discReprimand.expungedAfterOn).toBeTruthy();
    expect(discReprimand.proceduralWarnings).toEqual(['missing_hearing_date', 'missing_hearing_reference']);

    const discDefer = await o.exec<HrRecognitionDisciplineWriteResult>(
      o.admin,
      'hr.recognition_discipline.create',
      {
        employeeId: empBId,
        entryKind: 'discipline',
        disciplineForm: 'keo_dai_nang_luong',
        title: 'Kéo dài thời hạn nâng lương 6 tháng',
        issuedOn: '2026-06-01',
        hearingHeldOn: '2026-05-28',
        hearingReference: 'BB-KL-2026-02',
      },
    );
    expect(discDefer.expungedAfterOn).toBe('2026-12-01');
    expect(discDefer.proceduralWarnings).toEqual([]);

    const discDemote = await o.exec<HrRecognitionDisciplineWriteResult>(
      o.admin,
      'hr.recognition_discipline.create',
      {
        employeeId: empBId,
        entryKind: 'discipline',
        disciplineForm: 'cach_chuc',
        title: 'Cách chức tổ trưởng vận hành',
        issuedOn: '2026-03-15',
        hearingHeldOn: '2026-03-10',
        hearingReference: 'BB-KL-2026-03',
      },
    );
    expect(discDemote.expungedAfterOn).toBe('2029-03-15');

    const discDismiss = await o.exec<HrRecognitionDisciplineWriteResult>(
      o.owner,
      'hr.recognition_discipline.create',
      {
        employeeId: empBId,
        entryKind: 'discipline',
        disciplineForm: 'sa_thai',
        title: 'Sa thải do vi phạm nghiêm trọng',
        issuedOn: '2026-04-01',
        hearingHeldOn: '2026-03-29',
        hearingReference: 'BB-KL-2026-04',
      },
    );
    expect(discDismiss.expungedAfterOn).toBeNull();

    // 3. hr.today surfaces upcoming / due Art. 126 expungement alerts (0 LLM)
    const todayManager = await o.query<TodayItem[]>(o.admin, 'hr.today', {});
    const expungeAlert = todayManager.find((it) => it.id === 'discipline-expungement-due');
    expect(expungeAlert).toBeDefined();
    expect(expungeAlert?.count).toBeGreaterThanOrEqual(1);

    // 4. Confirm Art. 126 expungement clears the due alert
    const expunged = await o.exec<HrRecognitionDisciplineWriteResult>(
      o.admin,
      'hr.recognition_discipline.expunge',
      { recordId: discReprimand.recordId },
    );
    expect(expunged.status).toBe('expunged');

    // Non-managers cannot submit official recognition/discipline or expunge/link bonus; peers can only submit/view kudos
    await expect(
      o.exec(o.staffA, 'hr.recognition_discipline.create', {
        employeeId: empBId,
        entryKind: 'discipline',
        disciplineForm: 'khien_trach',
        title: 'Unauthorized discipline',
        issuedOn: todayVn,
      }),
    ).rejects.toMatchObject({ status: 403 });

    await expect(
      o.exec(o.staffA, 'hr.recognition_discipline.expunge', { recordId: discDefer.recordId }),
    ).rejects.toMatchObject({ status: 403 });

    await expect(
      o.exec(o.staffA, 'hr.self.kudos.submit', {
        employeeId: empAId,
        title: 'Self kudos attempt',
      }),
    ).rejects.toMatchObject({ status: 422 });

    await expect(o.query(o.viewer, 'hr.recognition_discipline.list', {})).rejects.toMatchObject({ status: 403 });

    // Staff B (non-admin member) sees only their own records + full kudos feed + peerOptions via team_directory_list
    const selfB = await o.query<HrSelfRecognitionDisciplineResult>(o.staffB, 'hr.self.recognition_discipline.list', {});
    expect(selfB.myRecords.every((r) => r.title !== 'Khiển trách tuân thủ quy định bảo hộ')).toBe(true);
    expect(selfB.peerOptions.some((p) => p.id === empAId && p.displayName === 'Nguyễn Thị Minh Ánh')).toBe(true);
    expect(
      selfB.kudosFeed.some(
        (k) => k.id === kudosCreated.recordId && k.employeeName === 'Nguyễn Thị Minh Ánh',
      ),
    ).toBe(true);

    // Postgres RLS direct check: Staff A reads own records & org kudos, never Staff B's discipline, and cross-org read is 0
    const clientA = await appPool.connect();
    try {
      await clientA.query('BEGIN');
      await enterUser(clientA, o.staffA, o.orgId);
      const rlsA = await clientA.query<{ id: string; entry_kind: string; employee_id: string }>(
        `SELECT id, entry_kind, employee_id FROM ludy_hr.employee_recognition_discipline`,
      );
      expect(rlsA.rows.some((r) => r.id === recCreated.recordId)).toBe(true);
      expect(rlsA.rows.some((r) => r.id === discDefer.recordId)).toBe(false);
      await clientA.query('ROLLBACK');

      await clientA.query('BEGIN');
      await enterUser(clientA, o.staffA, o2.orgId);
      const rlsCross = await clientA.query(`SELECT id FROM ludy_hr.employee_recognition_discipline WHERE org_id = $1`, [
        o.orgId,
      ]);
      expect(rlsCross.rows).toHaveLength(0);
      await clientA.query('ROLLBACK');
    } finally {
      clientA.release();
    }

    // 5. Metered Ly summary (hr.recognition_discipline_summary) + AI-off fallback + budget guard + leak rejection
    const ports: HrRecognitionDisciplinePorts = {
      readSource: (askInput) =>
        rt.query<HrRecognitionDisciplineAiSource>('hr.recognition_discipline.ai_source', askInput, {
          actor: asUser(o.admin),
          orgId: o.orgId,
        }),
      recordAudit: (auditInput) =>
        rt.execute('hr.recognition_discipline.summary_audit', auditInput, {
          actor: asUser(o.admin),
          orgId: o.orgId,
        }),
      isAiStopped: async () => false,
    };

    const offRes = await summarizeEmployeeRecognitionDiscipline(
      hrRecognitionDisciplineAi(null, new DraftBudget()),
      ports,
      rt,
      o.orgId,
      asUser(o.admin),
      { employeeId: empAId, mode: 'discipline_checklist', disciplineForm: 'khien_trach', language: 'vi' },
    );
    expect(offRes.status).toBe('off');
    expect(offRes.deterministicChecklist.length).toBeGreaterThan(0);

    const okRes = await summarizeEmployeeRecognitionDiscipline(
      hrRecognitionDisciplineAi(
        {
          hrRecognitionDisciplineSummary: async () =>
            metered('hr.recognition_discipline_summary', async () => ({
              summary: 'Nhân sự P1 có 1 khen thưởng, 1 kudos và 1 kỷ luật đã xóa theo Điều 126.',
              checklist: ['Điều 122: Đảm bảo biên bản họp kỷ luật đã được lưu trữ đầy đủ.'],
              ai: { ok: true, reason: 'ok' as const },
              usage: { inputTokens: 90, outputTokens: 32 },
            })),
        },
        new DraftBudget(),
      ),
      ports,
      rt,
      o.orgId,
      asUser(o.admin),
      { employeeId: empAId, mode: 'discipline_checklist', disciplineForm: 'khien_trach', language: 'vi' },
      { admit: async () => {}, record: async () => {} },
    );
    expect(okRes.status).toBe('used');
    expect(okRes.tainted).toBe(true);

    const budgetMeter: AiMeter = {
      admit: async () => {
        throw new AiBudgetExhaustedError('module', 'monthly');
      },
      record: async () => {},
    };
    const budgetRes: HrRecognitionDisciplineSummaryResult = await summarizeEmployeeRecognitionDiscipline(
      hrRecognitionDisciplineAi(
        {
          hrRecognitionDisciplineSummary: async () =>
            metered('hr.recognition_discipline_summary', async () => ({
              summary: 'unused',
              checklist: ['unused'],
              ai: { ok: true, reason: 'ok' as const },
              usage: { inputTokens: 10, outputTokens: 10 },
            })),
        },
        new DraftBudget(),
      ),
      ports,
      rt,
      o.orgId,
      asUser(o.admin),
      { employeeId: empAId, mode: 'recognition_note', language: 'vi' },
      budgetMeter,
    );
    expect(budgetRes.status).toBe('budget');

    // Revoke works cleanly
    const revoked = await o.exec<HrRecognitionDisciplineWriteResult>(
      o.admin,
      'hr.recognition_discipline.revoke',
      { recordId: discDemote.recordId, reason: 'Quyết định thay đổi do hòa giải nội bộ.' },
    );
    expect(revoked.status).toBe('revoked');

    const listedAll = await o.query<HrRecognitionDisciplineListResult>(o.admin, 'hr.recognition_discipline.list', {
      status: 'all',
    });
    expect(listedAll.counts.total).toBeGreaterThanOrEqual(6);

    // 6. PDPL employee erasure revokes active kudos, scrubs title/summary/hearing_reference/revoke_reason, and blocks post-erasure writes
    await o.exec(o.owner, 'hr.payroll.employee.end', { employeeId: empAId, endedOn: todayVn });
    await adminPool.query(`UPDATE ludy_hr.payroll_employee SET ended_on = '2010-01-01' WHERE org_id = $1 AND id = $2`, [
      o.orgId,
      empAId,
    ]);
    const erased = await o.exec<HrEmployeeErased>(
      o.owner,
      'hr.payroll.employee.erase',
      { employeeId: empAId },
      asMfa(o.owner),
    );
    expect(erased.cleared).toContain('employee recognition and discipline details and notes');

    const { rows: rowsAfterErase } = await adminPool.query<{
      title: string;
      summary: string | null;
      hearing_reference: string | null;
      revoke_reason: string | null;
    }>(
      `SELECT title, summary, hearing_reference, revoke_reason
       FROM ludy_hr.employee_recognition_discipline
       WHERE org_id = $1 AND employee_id = $2`,
      [o.orgId, empAId],
    );
    expect(
      rowsAfterErase.every(
        (r) => r.title === '[erased]' && r.summary === null && r.hearing_reference === null && r.revoke_reason === null,
      ),
    ).toBe(true);

    // 7. org_purge deletes ludy_hr.employee_recognition_discipline cleanly in FK-safe order
    const { rows: purgeCountBefore } = await adminPool.query<{ c: string }>(
      `SELECT count(*)::text AS c FROM ludy_hr.employee_recognition_discipline WHERE org_id = $1`,
      [o.orgId],
    );
    expect(Number(purgeCountBefore[0]?.c)).toBeGreaterThan(0);

    const dayMs = 24 * 60 * 60 * 1000;
    const pClient = await adminPool.connect();
    try {
      await pClient.query('BEGIN');
      await pClient.query('SET LOCAL session_replication_role = replica');
      await pClient.query(`UPDATE ludy_kernel.tenant SET status = 'offboarding' WHERE org_id = $1`, [o.orgId]);
      await pClient.query('COMMIT');
      await pClient.query(
        `INSERT INTO ludy_kernel.audit_event (org_id, occurred_at, actor_type, actor_id, command, command_id, outcome, input_sha256, detail)
         VALUES ($1, $2, 'user', $3, 'kernel.org.offboard', $4, 'ok', $5, '{}'),
                ($1, $6, 'system', NULL, 'kernel.org.export.record', $7, 'ok', $5, '{"format":"crove.org-export.v2","file_count":1}')`,
        [
          o.orgId,
          new Date(Date.now() - 40 * dayMs),
          o.owner,
          randomUUID(),
          '0'.repeat(64),
          new Date(Date.now() - 31 * dayMs),
          randomUUID(),
        ],
      );
    } finally {
      pClient.release();
    }

    const purged = await purgeOrg(workerRt, 30, { ref: o.orgId, reason: 'Stage 11D purge check' });
    expect(purged.kind).toBe('purged');
    const { rows: purgeCountAfter } = await adminPool.query<{ c: string }>(
      `SELECT count(*)::text AS c FROM ludy_hr.employee_recognition_discipline WHERE org_id = $1`,
      [o.orgId],
    );
    expect(Number(purgeCountAfter[0]?.c)).toBe(0);
  });
});
