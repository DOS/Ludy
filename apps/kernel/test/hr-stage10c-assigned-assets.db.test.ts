// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 integration tests for HR Stage 10C (#6407):
// - Org-wide assigned assets handoff ledger (hr.assets.ledger) + filters + le_scope/tenant RLS
// - Issue/return condition, warranty expiry, return due date, and onboarding_submission linkage
// - Employee self-service receipt acknowledgement (hr.self.assets.acknowledge) + column/trigger isolation
// - hr.today deterministic overdue-return asset alerts (0 LLM, 0 PII)
// - Stage 8D offboarding clearance gate blocking asset & settlement task completion until returned/waived
// - Ly unreturned-asset clearance summary (metered, P1 pseudonymized, 100% AI-off deterministic fallback)
// - PDPL erasure of acknowledged_note + serial_number + notes with post-erasure immutability guard
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { metered, type AiMeter } from '@ludy/agent';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { vietnamToday } from '@ludy/kernel-contract';
import type {
  HrAssetClearanceSummaryResult,
  HrAssetLedgerResult,
  HrAssetView,
  HrAssetWriteResult,
  HrEmployeeErased,
  HrOffboardingBootstrapResult,
  HrOffboardingChecklistView,
  HrOffboardingCompleteTerminationResult,
  HrOffboardingTaskWriteResult,
  HrSelfAssetAcknowledgeResult,
  HrSelfAssetView,
  HrSelfOnboardingSubmitResult,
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
  type HrAssetClearanceAiSource,
} from '@ludy/mod-hr';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import {
  hrAssetClearanceAi,
  summarizeEmployeeAssetClearance,
  type HrAssetClearancePorts,
} from '../src/hr-asset-clearance-ai.ts';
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

suite('HR Stage 10C Assigned Assets Handoff Ledger on PostgreSQL 17 (#6407)', () => {
  const dbName = `ludy_test_hr10c_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let adminPool: pg.Pool;
  let appPool: pg.Pool;
  let workerPool: pg.Pool;
  let rt: Runtime;
  let workerRt: Runtime;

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
      upsertIdentity(db, { issuer: 'hr10c', subject: `${role}-${tag}`, email: `${role}-${tag}@hr10c.test`, name });
    const owner = await person('owner', 'Chủ Doanh Nghiệp');
    const admin = await person('admin', 'Quản Trị Nhân Sự');
    const staffA = await person('staffa', 'Nguyễn Thị Minh Ánh');
    const staffB = await person('staffb', 'Trần Văn Bình');
    const viewer = await person('viewer', 'Người Xem');

    const { orgId } = await createOrg(rt, asUser(owner), `Cty Stage 10C ${tag}`);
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

    const store = makeMemoryBlobStore();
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
    const rootPool = new pg.Client({ connectionString: ADMIN });
    await rootPool.connect();
    await rootPool.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await rootPool.end();
  });

  it('tracks org-wide ledger, onboarding link, self receipt acknowledgement, hr.today overdue alert, Stage 8D clearance gate, Ly summary, and PDPL erase', async () => {
    const o = await setupOrg();
    const o2 = await setupOrg();

    const empA = (
      await o.exec<HrWritten>(
        o.owner,
        'hr.payroll.employee.add',
        {
          displayName: 'Nguyễn Thị Minh Ánh',
          jobTitle: 'Kỹ sư Phần mềm',
          employment: {
            effectiveFrom: '2025-01-10',
            contractType: 'indefinite',
            region: 'I',
            baseWage: '22000000',
          },
        },
        asMfa(o.owner),
      )
    ).employeeId as string;
    await o.exec(o.owner, 'hr.payroll.employee.link_member', { employeeId: empA, userId: o.staffA }, asMfa(o.owner));

    const empB = (
      await o.exec<HrWritten>(
        o.owner,
        'hr.payroll.employee.add',
        {
          displayName: 'Trần Văn Bình',
          jobTitle: 'Kế toán viên',
          employment: {
            effectiveFrom: '2025-02-01',
            contractType: 'indefinite',
            region: 'I',
            baseWage: '16000000',
          },
        },
        asMfa(o.owner),
      )
    ).employeeId as string;
    await o.exec(o.owner, 'hr.payroll.employee.link_member', { employeeId: empB, userId: o.staffB }, asMfa(o.owner));

    // Employee A submits onboarding confirmation; HR assigns equipment linked to that onboarding submission.
    const obA = await o.exec<HrSelfOnboardingSubmitResult>(o.staffA, 'hr.self.onboarding.submit', {
      contactConfirmed: true,
      idConfirmed: true,
      bankConfirmed: true,
      handbookConfirmed: true,
      note: 'Đã nhận đầy đủ thông tin nhận việc',
    });

    // Rejects linking another employee's onboarding submission!
    await expect(
      o.exec(o.admin, 'hr.assets.assign', {
        employeeId: empB,
        assetCode: 'TS-X-99',
        assetName: 'Laptop Khác Nhân Sự',
        handedOverOn: '2025-02-05',
        onboardingSubmissionId: obA.submissionId,
      }),
    ).rejects.toMatchObject({ code: 'HR_ONBOARDING_NOT_FOUND', status: 404 });

    // Rejects returnDueOn < handedOverOn!
    await expect(
      o.exec(o.admin, 'hr.assets.assign', {
        employeeId: empA,
        assetCode: 'TS-DATE-BAD',
        assetName: 'Laptop Bad Date',
        handedOverOn: '2026-03-10',
        returnDueOn: '2026-03-01',
      }),
    ).rejects.toMatchObject({ code: 'HR_ASSET_RETURN_DUE_BEFORE_HANDOVER', status: 422 });

    const todayVn = vietnamToday();
    // Overdue asset for empA (strictly returnDueOn < todayVn)
    const laptopA = await o.exec<HrAssetWriteResult>(o.admin, 'hr.assets.assign', {
      employeeId: empA,
      assetCode: 'TS-MBP-10C',
      assetName: 'MacBook Pro 14 M4',
      serialNumber: 'C02STAGE10C',
      conditionOnIssue: 'Mới 100%, nguyên hộp và sạc 70W',
      warrantyExpiresOn: '2028-01-10',
      returnDueOn: '2025-06-01',
      onboardingSubmissionId: obA.submissionId,
      handedOverOn: '2025-01-15',
      notes: 'Bàn giao lúc nhận việc',
    });

    // Non-overdue asset for empB: due TODAY (returnDueOn === todayVn must NOT be flagged overdue until tomorrow)
    const monitorB = await o.exec<HrAssetWriteResult>(o.admin, 'hr.assets.assign', {
      employeeId: empB,
      assetCode: 'TS-MON-10C',
      assetName: 'Dell UltraSharp 27',
      serialNumber: 'DL10C999',
      conditionOnIssue: 'Tốt, không trầy xước',
      returnDueOn: todayVn,
      handedOverOn: '2025-02-05',
    });

    // 1. Org-wide ledger + filters + RBAC + tenant isolation
    const ledgerAll = await o.query<HrAssetLedgerResult>(o.admin, 'hr.assets.ledger', {});
    expect(ledgerAll.counts).toEqual({
      assigned: 2,
      overdue: 1,
      unacknowledged: 2,
      returned: 0,
      lostWaived: 0,
    });
    expect(ledgerAll.rows).toHaveLength(2);
    const laptopLedgerRow = ledgerAll.rows.find((r) => r.id === laptopA.assetId)!;
    const monitorLedgerRow = ledgerAll.rows.find((r) => r.id === monitorB.assetId)!;
    expect(laptopLedgerRow.overdue).toBe(true);
    expect(monitorLedgerRow.overdue).toBe(false);
    expect(laptopLedgerRow.onboardingSubmissionId).toBe(obA.submissionId);
    expect(laptopLedgerRow.onboardingSubmissionStatus).toBe('pending');
    expect(laptopLedgerRow.conditionOnIssue).toBe('Mới 100%, nguyên hộp và sạc 70W');

    const ledgerOverdue = await o.query<HrAssetLedgerResult>(o.owner, 'hr.assets.ledger', { overdueOnly: true });
    expect(ledgerOverdue.rows).toHaveLength(1);
    expect(ledgerOverdue.rows[0]?.id).toBe(laptopA.assetId);

    await expect(o.query(o.staffA, 'hr.assets.ledger', {})).rejects.toMatchObject({ status: 403 });
    await expect(o.query(o.viewer, 'hr.assets.ledger', {})).rejects.toMatchObject({ status: 403 });
    const otherOrgLedger = await o2.query<HrAssetLedgerResult>(o2.owner, 'hr.assets.ledger', {});
    expect(otherOrgLedger.rows).toHaveLength(0);

    // 2. Self-service receipt acknowledgement & cross-employee / SQL column isolation
    await expect(
      o.exec(o.staffB, 'hr.self.assets.acknowledge', { assetId: laptopA.assetId, note: 'Nhận nhầm' }),
    ).rejects.toMatchObject({ code: 'HR_ASSET_NOT_FOUND', status: 404 });

    await expect(
      o.exec(o.viewer, 'hr.self.assets.acknowledge', { assetId: laptopA.assetId }),
    ).rejects.toMatchObject({ status: 403 });

    const ack1 = await o.exec<HrSelfAssetAcknowledgeResult>(o.staffA, 'hr.self.assets.acknowledge', {
      assetId: laptopA.assetId,
      note: 'Đã kiểm tra máy và sạc hoạt động bình thường',
    });
    expect(ack1.status).toBe('assigned');
    expect(ack1.acknowledgedNote).toBe('Đã kiểm tra máy và sạc hoạt động bình thường');
    expect(ack1.acknowledgedAt).toBeTruthy();

    // Idempotent repeat acknowledgement keeps original timestamp & note
    const ack2 = await o.exec<HrSelfAssetAcknowledgeResult>(o.staffA, 'hr.self.assets.acknowledge', {
      assetId: laptopA.assetId,
      note: 'Ghi chú khác',
    });
    expect(ack2).toEqual(ack1);

    const selfListA = await o.query<HrSelfAssetView[]>(o.staffA, 'hr.self.assets.list', {});
    expect(selfListA[0]?.acknowledgedByEmployeeAt).toBe(ack1.acknowledgedAt);
    expect(selfListA[0]?.acknowledgedNote).toBe('Đã kiểm tra máy và sạc hoạt động bình thường');
    expect(selfListA[0]?.overdue).toBe(true);
    expect(selfListA[0]).not.toHaveProperty('notes');
    expect(selfListA[0]).not.toHaveProperty('clearedBy');

    // Direct SQL privilege & trigger isolation checks:
    // - member cannot mutate HR-only columns (status, condition_on_return, notes)
    // - admin/owner cannot forge employee acknowledgement columns
    const c = await appPool.connect();
    try {
      await c.query('BEGIN');
      await enterUser(c, o.staffB, o.orgId);
      await expect(
        c.query(
          `UPDATE ludy_hr.employee_asset_handover SET status = 'returned', returned_on = '2026-01-01', cleared_by = $1 WHERE org_id = $2 AND id = $3`,
          [o.staffB, o.orgId, monitorB.assetId],
        ),
      ).rejects.toThrow(/HR_ASSET_ADMIN_ONLY/);
      await c.query('ROLLBACK');

      await c.query('BEGIN');
      await enterUser(c, o.admin, o.orgId);
      await expect(
        c.query(
          `UPDATE ludy_hr.employee_asset_handover SET acknowledged_by_employee_at = now(), acknowledged_note = 'Forged' WHERE org_id = $1 AND id = $2`,
          [o.orgId, monitorB.assetId],
        ),
      ).rejects.toThrow(/HR_ASSET_SELF_ACK_ONLY/);
      await c.query('ROLLBACK');
    } finally {
      c.release();
    }

    // 3. hr.today overdue-return alert (0 LLM, 0 PII)
    const todayItems = await o.query<TodayItem[]>(o.owner, 'hr.today', {});
    const overdueAlert = todayItems.find((item) => item.id === 'assets-overdue-return');
    expect(overdueAlert).toBeDefined();
    expect(overdueAlert?.count).toBe(1);
    expect(overdueAlert?.severity).toBe('block');
    expect(overdueAlert?.href).toBe('/hr/employees');
    expect(overdueAlert?.dueAt).toContain('2025-06-01');

    // 4. Ly unreturned-asset clearance summary (AI-off deterministic + metered P1 pseudonymized)
    const ports: HrAssetClearancePorts = {
      readSource: (inp) => o.query<HrAssetClearanceAiSource>(o.admin, 'hr.assets.clearance_ai_source', inp),
      recordAudit: (inp) => o.exec(o.admin, 'hr.assets.clearance_audit', inp),
      isAiStopped: async () => false,
    };

    const offSummary = await summarizeEmployeeAssetClearance(
      hrAssetClearanceAi(null, new DraftBudget()),
      ports,
      rt,
      o.orgId,
      asUser(o.admin),
      { employeeId: empA, lang: 'vi' },
    );
    expect(offSummary.status).toBe('off');
    expect(offSummary.tainted).toBe(true);
    expect(offSummary.unreturnedCount).toBe(1);
    expect(offSummary.overdueCount).toBe(1);
    expect(offSummary.summary).toContain('TS-MBP-10C');

    let capturedPrompt = '';
    const meterCalls: number[] = [];
    const customMeter: AiMeter = {
      admit: async () => {},
      record: async (_call, usage) => {
        meterCalls.push(usage.inputTokens + usage.outputTokens);
      },
    };
    const fakeReader = {
      hrAssetClearanceSummary: async (
        _input: Parameters<NonNullable<Parameters<typeof hrAssetClearanceAi>[0]>['hrAssetClearanceSummary'] & ((...args: never[]) => unknown)>[0],
      ) => {
        const res = await metered('hr.asset_clearance_summary', async () => {
          capturedPrompt = JSON.stringify(_input);
          return {
            output: {
              summary: 'P1 còn 1 tài sản chưa thu hồi quá hạn (TS-MBP-10C MacBook Pro 14 M4).',
            },
            usage: { inputTokens: 80, outputTokens: 25 },
          };
        });
        return {
          summary: res.output.summary,
          ai: { ok: true as const, reason: 'ok' as const },
        };
      },
    };

    const clearanceBudget = new DraftBudget();
    const aiSummary: HrAssetClearanceSummaryResult = await summarizeEmployeeAssetClearance(
      hrAssetClearanceAi(
        fakeReader as unknown as Parameters<typeof hrAssetClearanceAi>[0],
        clearanceBudget,
      ),
      ports,
      rt,
      o.orgId,
      asUser(o.admin),
      { employeeId: empA, lang: 'vi' },
      customMeter,
    );
    expect(aiSummary.status).toBe('used');
    expect(aiSummary.summary).toContain('TS-MBP-10C');
    expect(capturedPrompt).not.toContain('Nguyễn Thị Minh Ánh');
    expect(capturedPrompt).not.toContain('C02STAGE10C');
    expect(meterCalls).toEqual([105]);

    // Consecutive calls on the same DraftBudget must release the 1-in-flight concurrency slot
    // on both success and thrown-error paths (#discussion_r4804980246).
    const failingReader = {
      hrAssetClearanceSummary: async () => {
        throw new Error('transient upstream failure');
      },
    };
    await expect(
      summarizeEmployeeAssetClearance(
        hrAssetClearanceAi(
          failingReader as unknown as Parameters<typeof hrAssetClearanceAi>[0],
          clearanceBudget,
        ),
        ports,
        rt,
        o.orgId,
        asUser(o.admin),
        { employeeId: empA, lang: 'vi' },
        customMeter,
      ),
    ).rejects.toThrow('transient upstream failure');

    const aiSummaryAfterFailure: HrAssetClearanceSummaryResult = await summarizeEmployeeAssetClearance(
      hrAssetClearanceAi(
        fakeReader as unknown as Parameters<typeof hrAssetClearanceAi>[0],
        clearanceBudget,
      ),
      ports,
      rt,
      o.orgId,
      asUser(o.admin),
      { employeeId: empA, lang: 'vi' },
      customMeter,
    );
    expect(aiSummaryAfterFailure.status).toBe('used');

    // 5. Stage 8D offboarding clearance gate blocks asset & settlement tasks until returned/waived
    await o.exec<HrOffboardingBootstrapResult>(o.admin, 'hr.offboarding.bootstrap', {
      employeeId: empA,
      endedOn: todayVn,
    });
    const checklist1 = await o.query<HrOffboardingChecklistView>(o.admin, 'hr.offboarding.checklist', {
      employeeId: empA,
      endedOn: todayVn,
    });
    expect(checklist1.unreturnedAssetsCount).toBe(1);
    const assetTask = checklist1.tasks.find((t) => t.category === 'asset')!;
    const settlementTask = checklist1.tasks.find((t) => t.category === 'settlement')!;
    const handoverTask = checklist1.tasks.find((t) => t.category === 'handover')!;

    await expect(
      o.exec(o.admin, 'hr.offboarding.task.update', { taskId: assetTask.id, status: 'completed' }),
    ).rejects.toMatchObject({ code: 'HR_UNRETURNED_ASSETS', status: 409 });
    await expect(
      o.exec(o.admin, 'hr.offboarding.task.update', { taskId: settlementTask.id, status: 'completed' }),
    ).rejects.toMatchObject({ code: 'HR_UNRETURNED_ASSETS', status: 409 });

    // A settlement task carrying a linkedAssetId of an already-returned asset MUST still block while laptopA remains assigned!
    const mouseA = await o.exec<HrAssetWriteResult>(o.admin, 'hr.assets.assign', {
      employeeId: empA,
      assetCode: 'TS-MOUSE-10C',
      assetName: 'Logitech MX Master',
      handedOverOn: '2025-01-15',
    });
    await o.exec<HrAssetWriteResult>(o.admin, 'hr.assets.update_status', {
      assetId: mouseA.assetId,
      status: 'returned',
      returnedOn: todayVn,
    });
    const linkedSettlementTask = await o.exec<HrOffboardingTaskWriteResult>(o.admin, 'hr.offboarding.task.add', {
      employeeId: empA,
      title: 'Quyết toán cuối kỳ kèm kiểm tra chuột đã trả',
      category: 'settlement',
      linkedAssetId: mouseA.assetId,
    });
    await expect(
      o.exec(o.admin, 'hr.offboarding.task.update', { taskId: linkedSettlementTask.taskId, status: 'completed' }),
    ).rejects.toMatchObject({ code: 'HR_UNRETURNED_ASSETS', status: 409 });

    await expect(
      o.exec(
        o.owner,
        'hr.offboarding.complete_termination',
        { employeeId: empA, endedOn: todayVn, confirmTermination: true, revokeWorkspaceAccess: true },
        asMfa(o.owner),
      ),
    ).rejects.toMatchObject({ code: 'HR_UNRETURNED_ASSETS', status: 409 });

    // Return empA asset with conditionOnReturn -> overdue alert clears, settlement & termination pass!
    await o.exec<HrAssetWriteResult>(o.admin, 'hr.assets.update_status', {
      assetId: laptopA.assetId,
      status: 'returned',
      returnedOn: todayVn,
      conditionOnReturn: 'Tốt, trầy nhẹ vỏ ngoài',
    });

    const listAAfter = await o.query<HrAssetView[]>(o.admin, 'hr.assets.list', { employeeId: empA });
    const laptopAfter = listAAfter.find((r) => r.id === laptopA.assetId);
    expect(laptopAfter?.conditionOnReturn).toBe('Tốt, trầy nhẹ vỏ ngoài');
    expect(laptopAfter?.overdue).toBe(false);

    const todayAfterReturn = await o.query<TodayItem[]>(o.owner, 'hr.today', {});
    expect(todayAfterReturn.find((item) => item.id === 'assets-overdue-return')).toBeUndefined();

    await o.exec(o.admin, 'hr.offboarding.task.update', { taskId: assetTask.id, status: 'completed' });
    await o.exec(o.admin, 'hr.offboarding.task.update', { taskId: handoverTask.id, status: 'completed' });
    await o.exec(o.admin, 'hr.offboarding.task.update', { taskId: settlementTask.id, status: 'completed' });
    await o.exec(o.admin, 'hr.offboarding.task.update', { taskId: linkedSettlementTask.taskId, status: 'completed' });

    const termRes = await o.exec<HrOffboardingCompleteTerminationResult>(
      o.owner,
      'hr.offboarding.complete_termination',
      {
        employeeId: empA,
        endedOn: todayVn,
        confirmTermination: true,
        revokeWorkspaceAccess: true,
      },
      asMfa(o.owner),
    );
    expect(termRes.revokedUserId).toBe(o.staffA);

    // 6. PDPL erasure clears serial_number, notes, AND acknowledged_note while preserving non-PII hardware condition
    await adminPool.query(
      `UPDATE ludy_hr.payroll_employee SET ended_on = '2010-01-01' WHERE org_id = $1 AND id = $2`,
      [o.orgId, empA],
    );
    const erased = await o.exec<HrEmployeeErased>(
      o.owner,
      'hr.payroll.employee.erase',
      { employeeId: empA },
      asMfa(o.owner),
    );
    expect(erased.cleared).toContain('asset handover serial numbers and notes');

    const { rows: [erasedAssetRow] } = await adminPool.query<{
      serial_number: string | null;
      notes: string | null;
      acknowledged_note: string | null;
      condition_on_issue: string | null;
      condition_on_return: string | null;
    }>(
      `SELECT serial_number, notes, acknowledged_note, condition_on_issue, condition_on_return
         FROM ludy_hr.employee_asset_handover
        WHERE org_id = $1 AND id = $2`,
      [o.orgId, laptopA.assetId],
    );
    expect(erasedAssetRow).toEqual({
      serial_number: null,
      notes: null,
      acknowledged_note: null,
      condition_on_issue: 'Mới 100%, nguyên hộp và sạc 70W',
      condition_on_return: 'Tốt, trầy nhẹ vỏ ngoài',
    });

    await expect(
      adminPool.query(
        `UPDATE ludy_hr.employee_asset_handover SET acknowledged_note = 'Post erase' WHERE org_id = $1 AND id = $2`,
        [o.orgId, laptopA.assetId],
      ),
    ).rejects.toThrow(/HR_ASSET_ERASE_IMMUTABLE/);

    // 7. ludy_kernel.org_purge cleanly deletes employee_asset_handover linked to onboarding_submission_id (0 FK 23503 errors)
    const {
      rows: [linkedBeforePurge],
    } = await adminPool.query<{ onboarding_submission_id: string | null }>(
      `SELECT onboarding_submission_id FROM ludy_hr.employee_asset_handover WHERE org_id = $1 AND id = $2`,
      [o.orgId, laptopA.assetId],
    );
    expect(linkedBeforePurge?.onboarding_submission_id).toBe(obA.submissionId);

    const dayMs = 24 * 60 * 60 * 1000;
    const pClient = await adminPool.connect();
    let pInTx = false;
    let pBroken = false;
    try {
      await pClient.query('BEGIN');
      pInTx = true;
      await pClient.query('SET LOCAL session_replication_role = replica');
      await pClient.query(`UPDATE ludy_kernel.tenant SET status = 'offboarding' WHERE org_id = $1`, [o.orgId]);
      await pClient.query('COMMIT');
      pInTx = false;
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
    } catch (err) {
      if (pInTx) {
        await pClient.query('ROLLBACK').catch(() => {
          pBroken = true;
        });
      }
      throw err;
    } finally {
      pClient.release(pBroken);
    }

    const purged = await purgeOrg(workerRt, 30, { ref: o.orgId, reason: 'Stage 10C onboarding FK purge check' });
    expect(purged.kind).toBe('purged');
    for (const tbl of [
      'ludy_hr.offboarding_task',
      'ludy_hr.employee_asset_handover',
      'ludy_hr.onboarding_submission',
    ]) {
      const cntRes = await adminPool.query<{ cnt: number }>(`SELECT count(*)::int AS cnt FROM ${tbl} WHERE org_id = $1`, [
        o.orgId,
      ]);
      expect(cntRes.rows[0]?.cnt).toBe(0);
    }
  });
});
