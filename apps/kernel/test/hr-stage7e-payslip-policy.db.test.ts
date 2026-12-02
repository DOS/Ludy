// SPDX-License-Identifier: AGPL-3.0-only
// Stage 7E DB integration tests (#5382) on real PostgreSQL 17:
// 1. 1-click internal payslip publishing (`hr.payslip.publish`) refused on draft runs, idempotent on approved runs.
// 2. Staff lifecycle (`published` -> `viewed` -> `confirmed` / `disputed`) + admin dispute resolution (`hr.payslip.dispute.resolve`).
// 3. Audited policy/handbook read acknowledgements linked to `ludy_notes.note` (private note rejected, shared org note readable & acknowledged with timestamp).
// 4. Cross-tenant & staff-to-staff RLS isolation, direct SQL write-guard enforcement, audit log PII redaction.
// 5. Metered `Ly` `finance.payroll_explain` via `explainSelfPayslip` (no raw names sent, kill-switch & AI-off fallback).
// 6. PDPL erasure (`hr.payroll.employee.erase`) scrubs `dispute_reason` and `resolution_note` cleanly, and `org_purge` deletes both tables cleanly.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type {
  HrPayslip,
  HrPayslipPublishResult,
  HrPayslipReceiptView,
  HrPolicyAcknowledgementView,
  HrPolicyPublishResult,
  HrRunSheet,
  HrRunWritten,
  HrSelfPayslipReceiptView,
  HrSelfPolicyAcknowledgementView,
  HrWritten,
  NoteWritten,
} from '@ludy/kernel-contract';
import { CredentialVault, Runtime, SUBJECT_WRAP_INFO, SubjectVault, parseVaultKey, sha256Hex, type BlobStore } from '@ludy/kernel-runtime';
import { hrCommands, hrQueries } from '@ludy/mod-hr';
import { notesCommands, notesQueries } from '@ludy/mod-notes';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import { explainSelfPayslip, type PayrollExplainAi, type SelfPayrollExplainReads } from '../src/payroll-coworker-ai.ts';
import { orgPurgeCommand, purgeOrg } from '../src/org-purge.ts';
import { createSessionStatusSource } from '../src/sessions.ts';
import { enterUser } from './context-token.ts';
import { TEST_MANIFESTS } from './manifests.ts';

vi.mock('@ludy/l10n-vn', async (importOriginal) => {
  const real = await importOriginal<typeof import('@ludy/l10n-vn')>();
  return {
    ...real,
    PAYROLL_RULES: Object.freeze(real.PAYROLL_RULES.map((row) => Object.freeze({ ...row, status: 'confirmed' as const }))),
  };
});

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

suite('HR Stage 7E payslip publishing & policy acknowledgements (#5382)', () => {
  const dbName = `ludy_test_hr7e_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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

  async function setupOrg() {
    const tag = randomUUID().slice(0, 8);
    const db = createDb(appPool);
    const person = (role: string, name: string) =>
      upsertIdentity(db, { issuer: 'hr7e', subject: `${role}-${tag}`, email: `${role}-${tag}@hr7e.test`, name });
    const owner = await person('owner', 'Chủ Doanh Nghiệp');
    const admin = await person('admin', 'Quản Trị Nhân Sự');
    const staffA = await person('staffa', 'Nguyễn Văn An');
    const staffB = await person('staffb', 'Trần Thị Bình');
    const viewer = await person('viewer', 'Người Xem');

    const { orgId } = await createOrg(rt, asUser(owner), `Cty Stage 7E ${tag}`);
    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'member'), ($1, $5, 'viewer')`,
      [orgId, admin, staffA, staffB, viewer],
    );

    const exec = <T>(userId: string, command: string, input: unknown, actorOverride?: ReturnType<typeof asMfa>) =>
      rt.execute<T>(command, input, { actor: actorOverride ?? asUser(userId), orgId });
    const query = <T>(userId: string, q: string, input: unknown) =>
      rt.query<T>(q, input, { actor: asUser(userId), orgId });

    return { orgId, owner, admin, staffA, staffB, viewer, exec, query };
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
      commands: [...kernelCommands, ...hrCommands, ...notesCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...hrQueries, ...notesQueries],
    });
    workerRt = new Runtime(createDb(workerPool), { manifests: TEST_MANIFESTS, subjectVault }).register({
      commands: [...kernelCommands, ...hrCommands, ...notesCommands, orgPurgeCommand({ store })],
      queries: [...kernelQueries({ inboundDomain: null }), ...hrQueries, ...notesQueries],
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

  it('covers 1-click payslip publishing, viewed/confirmed/disputed/resolve, Ly explain, policy acks, RLS, PDPL erase & org_purge', async () => {
    const o = await setupOrg();
    const o2 = await setupOrg();

    const addEmp = async (displayName: string, userId: string, wage: string) => {
      const { employeeId } = await o.exec<HrWritten>(
        o.owner,
        'hr.payroll.employee.add',
        {
          displayName,
          jobTitle: 'Nhân viên',
          employment: { effectiveFrom: '2026-01-01', contractType: 'indefinite', region: 'I', baseWage: wage },
        },
        asMfa(o.owner),
      );
      await o.exec(o.owner, 'hr.payroll.employee.link_member', { employeeId, userId }, asMfa(o.owner));
      return employeeId as string;
    };

    const empA = await addEmp('Nguyễn Văn An', o.staffA, '15000000');
    const empB = await addEmp('Trần Thị Bình', o.staffB, '12000000');

    // 1. Open draft run and verify publishing is refused before approval.
    const opened = await o.exec<HrRunWritten>(o.owner, 'hr.payroll.run.open', { month: '2026-10' });
    await expect(o.exec(o.owner, 'hr.payslip.publish', { runId: opened.runId })).rejects.toMatchObject({
      code: 'HR_RUN_NOT_APPROVED',
      status: 409,
    });
    await expect(o.exec(o.staffA, 'hr.payslip.publish', { runId: opened.runId })).rejects.toMatchObject({
      code: 'FORBIDDEN',
      status: 403,
    });
    await expect(o.exec(o.viewer, 'hr.payslip.publish', { runId: opened.runId })).rejects.toMatchObject({
      code: 'FORBIDDEN',
      status: 403,
    });

    // Approve run (uses isolated immutable confirmed payroll rules from vi.mock).
    const sheet = await o.query<HrRunSheet>(o.owner, 'hr.payroll.run.sheet', { runId: opened.runId });
    await o.exec(
      o.owner,
      'hr.payroll.run.approve',
      { runId: opened.runId, fingerprint: sheet.fingerprint, acceptFlags: true },
      asMfa(o.owner),
    );

    // 2. 1-click publish payslips internally (idempotent on re-run).
    const pub1 = await o.exec<HrPayslipPublishResult>(o.admin, 'hr.payslip.publish', { runId: opened.runId });
    expect(pub1).toEqual({ runId: opened.runId, publishedCount: 2, alreadyPublishedCount: 0 });
    const pub2 = await o.exec<HrPayslipPublishResult>(o.owner, 'hr.payslip.publish', { runId: opened.runId });
    expect(pub2).toEqual({ runId: opened.runId, publishedCount: 0, alreadyPublishedCount: 2 });

    const adminReceipts = await o.query<HrPayslipReceiptView[]>(o.admin, 'hr.payslip.receipt.list', { runId: opened.runId });
    expect(adminReceipts).toHaveLength(2);
    expect(adminReceipts.every((r) => r.status === 'published')).toBe(true);

    // Cross-org and staff-to-staff isolation on receipt lists.
    expect(await o2.query<HrPayslipReceiptView[]>(o2.owner, 'hr.payslip.receipt.list', { runId: opened.runId })).toEqual([]);
    await expect(o.query(o.staffA, 'hr.payslip.receipt.list', { runId: opened.runId })).rejects.toMatchObject({ status: 403 });

    const staffAReceipts = await o.query<HrSelfPayslipReceiptView[]>(o.staffA, 'hr.self.payslip_receipt.list', {});
    const staffBReceipts = await o.query<HrSelfPayslipReceiptView[]>(o.staffB, 'hr.self.payslip_receipt.list', {});
    expect(staffAReceipts).toHaveLength(1);
    expect(staffBReceipts).toHaveLength(1);
    const recA = staffAReceipts[0]!;
    const recB = staffBReceipts[0]!;
    expect(recA.id).not.toBe(recB.id);

    // Staff A cannot view/confirm/dispute Staff B's receipt.
    await expect(o.exec(o.staffA, 'hr.self.payslip.view', { receiptId: recB.id })).rejects.toMatchObject({ status: 404 });
    await expect(o.exec(o.staffA, 'hr.self.payslip.confirm', { receiptId: recB.id })).rejects.toMatchObject({ status: 404 });
    await expect(
      o.exec(o.staffA, 'hr.self.payslip.dispute', { receiptId: recB.id, reason: 'Chạm nhầm' }),
    ).rejects.toMatchObject({ status: 404 });

    // 3. Ly `finance.payroll_explain` via `explainSelfPayslip` (no raw name leaked, AI-off fallback works).
    const lineA = sheet.lines.find((l) => l.employeeId === empA && l.kind === 'pay')!;
    const seenRequests: string[] = [];
    const seenForbidden: string[][] = [];
    const explainAi: PayrollExplainAi = {
      reader: {
        payrollExplain: async (req, opts) => {
          seenRequests.push(JSON.stringify(req));
          seenForbidden.push([...(opts?.forbidden ?? [])]);
          return { kind: 'text', text: 'Thu nhập tháng này được giữ nguyên theo hợp đồng.' };
        },
      },
      budget: new DraftBudget({ perUserPerMinute: 5, perOrgPerMinute: 20 }),
    };
    const selfReadsFor = (userId: string): SelfPayrollExplainReads => ({
      authorize: () => o.query(userId, 'hr.self.request_draft.context', {}),
      isAiStopped: async () => (await o.query<{ aiStopped: boolean }>(userId, 'hr.self.ai_status', {})).aiStopped,
      payslip: (lineId) => o.query<HrPayslip>(userId, 'hr.self.payslip.get', { lineId }),
    });
    const explained = await explainSelfPayslip(explainAi, selfReadsFor(o.staffA), o.orgId, o.staffA, lineA.id, 'vi');
    expect(explained).toEqual({ ai: 'used', text: 'Thu nhập tháng này được giữ nguyên theo hợp đồng.' });
    expect(seenRequests).toHaveLength(1);
    expect(seenRequests[0]).not.toContain('Nguyễn Văn An');
    expect(seenForbidden[0]).toContain('Nguyễn Văn An');

    // AI off works cleanly.
    const offExplained = await explainSelfPayslip({ reader: null, budget: explainAi.budget }, selfReadsFor(o.staffA), o.orgId, o.staffA, lineA.id, 'vi');
    expect(offExplained).toEqual({ ai: 'off', text: null });
    // Staff B cannot ask Ly about Staff A's payslip line.
    await expect(explainSelfPayslip(explainAi, selfReadsFor(o.staffB), o.orgId, o.staffB, lineA.id, 'vi')).rejects.toMatchObject({
      status: 404,
    });

    // 4. Viewed -> Confirmed (Staff A), Viewed -> Disputed -> Admin Resolved (Staff B).
    const viewedA = await o.exec<HrSelfPayslipReceiptView>(o.staffA, 'hr.self.payslip.view', { receiptId: recA.id });
    expect(viewedA.status).toBe('viewed');
    expect(viewedA.viewedAt).toBeTruthy();

    const confirmedA = await o.exec<HrSelfPayslipReceiptView>(o.staffA, 'hr.self.payslip.confirm', { receiptId: recA.id });
    expect(confirmedA.status).toBe('confirmed');
    expect(confirmedA.confirmedAt).toBeTruthy();

    const secretDispute = 'Thắc mắc tiền phụ cấp ăn trưa kỳ 10/2026 chưa đủ';
    const disputedB = await o.exec<HrSelfPayslipReceiptView>(o.staffB, 'hr.self.payslip.dispute', {
      receiptId: recB.id,
      reason: secretDispute,
    });
    expect(disputedB.status).toBe('disputed');
    expect(disputedB.disputeReason).toBe(secretDispute);

    // Staff B cannot re-confirm once disputed.
    await expect(o.exec(o.staffB, 'hr.self.payslip.confirm', { receiptId: recB.id })).rejects.toMatchObject({
      code: 'HR_PAYSLIP_RECEIPT_INVALID_STATE',
      status: 409,
    });

    // Admin resolves Staff B's dispute.
    const secretResolution = 'Đã kiểm tra và xác nhận bù thêm ở kỳ lương tháng sau';
    const resolvedB = await o.exec<HrPayslipReceiptView>(o.admin, 'hr.payslip.dispute.resolve', {
      receiptId: recB.id,
      resolutionNote: secretResolution,
    });
    expect(resolvedB.status).toBe('confirmed');
    expect(resolvedB.resolutionNote).toBe(secretResolution);
    expect(resolvedB.resolvedBy).toBe(o.admin);

    // 5. Policy & handbook read acknowledgements linked to Ludy Notes.
    const privateNote = await o.exec<NoteWritten>(o.owner, 'notes.note.create', {
      title: 'Ghi chú riêng tư',
      body: 'Nội dung nội bộ cá nhân',
      visibility: 'private',
    });
    const sharedNote = await o.exec<NoteWritten>(o.owner, 'notes.note.create', {
      title: 'Nội quy lao động 2026',
      body: 'Điều 1: Thời giờ làm việc 08:30 - 17:30.',
      visibility: 'org',
    });

    await expect(
      o.exec(o.owner, 'hr.policy.publish', { noteId: privateNote.noteId, policyVersion: 'v1' }),
    ).rejects.toMatchObject({ code: 'HR_POLICY_NOTE_NOT_SHARED', status: 422 });

    const policyPub = await o.exec<HrPolicyPublishResult>(o.owner, 'hr.policy.publish', {
      noteId: sharedNote.noteId,
      policyVersion: 'v1',
    });
    expect(policyPub).toMatchObject({
      noteId: sharedNote.noteId,
      policyTitle: 'Nội quy lao động 2026',
      policyVersion: 'v1',
      publishedCount: 2,
      alreadyPublishedCount: 0,
    });

    // Re-publishing same version is idempotent.
    const policyPub2 = await o.exec<HrPolicyPublishResult>(o.owner, 'hr.policy.publish', {
      noteId: sharedNote.noteId,
      policyVersion: 'v1',
    });
    expect(policyPub2.publishedCount).toBe(0);
    expect(policyPub2.alreadyPublishedCount).toBe(2);

    const staffAPolicies = await o.query<HrSelfPolicyAcknowledgementView[]>(o.staffA, 'hr.self.policy.acknowledgement.list', {});
    const staffBPolicies = await o.query<HrSelfPolicyAcknowledgementView[]>(o.staffB, 'hr.self.policy.acknowledgement.list', {});
    expect(staffAPolicies).toHaveLength(1);
    expect(staffBPolicies).toHaveLength(1);
    expect(staffAPolicies[0]!.noteBody).toContain('08:30 - 17:30');
    expect(staffAPolicies[0]!.status).toBe('pending');

    // Cross-staff policy acknowledgement blocked.
    await expect(
      o.exec(o.staffA, 'hr.self.policy.acknowledge', { acknowledgementId: staffBPolicies[0]!.id }),
    ).rejects.toMatchObject({ status: 404 });

    const ackedA = await o.exec<HrSelfPolicyAcknowledgementView>(o.staffA, 'hr.self.policy.acknowledge', {
      acknowledgementId: staffAPolicies[0]!.id,
    });
    expect(ackedA.status).toBe('acknowledged');
    expect(ackedA.acknowledgedAt).toBeTruthy();

    const adminAcks = await o.query<HrPolicyAcknowledgementView[]>(o.owner, 'hr.policy.acknowledgement.list', {});
    expect(adminAcks).toHaveLength(2);
    expect(adminAcks.filter((a) => a.status === 'acknowledged')).toHaveLength(1);

    // 6. Direct SQL write-guard enforcement (admin cannot confirm/ack on behalf of staff; staff cannot delete or tamper).
    const sqlClient = await appPool.connect();
    try {
      await sqlClient.query('BEGIN');
      await enterUser(sqlClient, o.admin, o.orgId);
      await expect(
        sqlClient.query(`UPDATE ludy_hr.policy_acknowledgement SET status = 'acknowledged', acknowledged_at = pg_catalog.now() WHERE org_id = $1 AND id = $2`, [
          o.orgId,
          staffBPolicies[0]!.id,
        ]),
      ).rejects.toMatchObject({ code: '42501' });
      await sqlClient.query('ROLLBACK');

      await sqlClient.query('BEGIN');
      await enterUser(sqlClient, o.staffA, o.orgId);
      await expect(
        sqlClient.query(`DELETE FROM ludy_hr.payslip_receipt WHERE org_id = $1 AND id = $2`, [o.orgId, recA.id]),
      ).rejects.toMatchObject({ code: '42501' });
      await sqlClient.query('ROLLBACK');
    } finally {
      sqlClient.release();
    }

    // 7. Audit log carries no raw dispute_reason or resolution_note.
    const auditRows = await adminPool.query<{ detail: unknown }>(
      `SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command IN ('hr.self.payslip.dispute', 'hr.payslip.dispute.resolve')`,
      [o.orgId],
    );
    const auditText = JSON.stringify(auditRows.rows);
    expect(auditText).not.toContain(secretDispute);
    expect(auditText).not.toContain(secretResolution);

    // 8. PDPL erasure scrubs dispute_reason & resolution_note cleanly.
    await o.exec(o.owner, 'hr.payroll.employee.end', { employeeId: empB, endedOn: '2026-10-31' });
    const erasePrep = await adminPool.connect();
    try {
      await erasePrep.query('BEGIN');
      await erasePrep.query('SET LOCAL session_replication_role = replica');
      await erasePrep.query(
        `UPDATE ludy_hr.payroll_employee
            SET ended_on = ((pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date - interval '10 years 1 day')::date
          WHERE id = $1`,
        [empB],
      );
      await erasePrep.query('COMMIT');
    } finally {
      erasePrep.release();
    }
    await o.exec(o.owner, 'hr.payroll.employee.erase', { employeeId: empB }, asMfa(o.owner));

    const erasedRow = (
      await adminPool.query<{ dispute_reason: string | null; resolution_note: string | null }>(
        `SELECT dispute_reason, resolution_note FROM ludy_hr.payslip_receipt WHERE org_id = $1 AND id = $2`,
        [o.orgId, recB.id],
      )
    ).rows[0]!;
    expect(erasedRow.dispute_reason).toBeNull();
    expect(erasedRow.resolution_note).toBeNull();

    // 9. org_purge deletes payslip_receipt and policy_acknowledgement cleanly.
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
    const purged = await purgeOrg(workerRt, 30, { ref: o.orgId, reason: 'Stage 7E cleanup' });
    expect(purged.kind).toBe('purged');

    for (const tbl of ['ludy_hr.payslip_receipt', 'ludy_hr.policy_acknowledgement']) {
      const left = (
        await adminPool.query<{ c: string }>(`SELECT count(*)::text AS c FROM ${tbl} WHERE org_id = $1`, [o.orgId])
      ).rows[0]?.c;
      expect(left, tbl).toBe('0');
    }
  });

  it('enforces Stage 7E follow-ups (#5449): INSERT guards, CHECK, dropped index, self-dispute four-eyes, single authorize, receipt limit, batched notes', async () => {
    const o = await setupOrg();

    const addEmp = async (displayName: string, userId: string, wage: string) => {
      const { employeeId } = await o.exec<HrWritten>(
        o.owner,
        'hr.payroll.employee.add',
        {
          displayName,
          jobTitle: 'Nhân viên',
          employment: { effectiveFrom: '2026-01-01', contractType: 'indefinite', region: 'I', baseWage: wage },
        },
        asMfa(o.owner),
      );
      await o.exec(o.owner, 'hr.payroll.employee.link_member', { employeeId, userId }, asMfa(o.owner));
      return employeeId as string;
    };

    const empAdmin = await addEmp('Quản Trị Nhân Sự', o.admin, '18000000');
    const empA = await addEmp('Nguyễn Văn An', o.staffA, '15000000');

    const openApproveAndPublish = async (month: string) => {
      const opened = await o.exec<HrRunWritten>(o.owner, 'hr.payroll.run.open', { month });
      const sheet = await o.query<HrRunSheet>(o.owner, 'hr.payroll.run.sheet', { runId: opened.runId });
      await o.exec(
        o.owner,
        'hr.payroll.run.approve',
        { runId: opened.runId, fingerprint: sheet.fingerprint, acceptFlags: true },
        asMfa(o.owner),
      );
      await o.exec<HrPayslipPublishResult>(o.owner, 'hr.payslip.publish', { runId: opened.runId });
      return { runId: opened.runId, sheet };
    };

    const runOct = await openApproveAndPublish('2026-10');
    const runNov = await openApproveAndPublish('2026-11');

    // 1. Honor caller `limit` on `hr.self.payslip_receipt.list`.
    const allStaffAReceipts = await o.query<HrSelfPayslipReceiptView[]>(o.staffA, 'hr.self.payslip_receipt.list', {});
    expect(allStaffAReceipts).toHaveLength(2);
    const limitedStaffAReceipts = await o.query<HrSelfPayslipReceiptView[]>(o.staffA, 'hr.self.payslip_receipt.list', { limit: 1 });
    expect(limitedStaffAReceipts).toHaveLength(1);
    expect(limitedStaffAReceipts[0]!.month).toBe('2026-11');

    // 2. Self-dispute four-eyes rule: admin linked to an employee cannot resolve their own payslip dispute (app + DB trigger).
    const adminSelfReceipts = await o.query<HrSelfPayslipReceiptView[]>(o.admin, 'hr.self.payslip_receipt.list', { limit: 1 });
    expect(adminSelfReceipts).toHaveLength(1);
    const adminRec = adminSelfReceipts[0]!;
    await o.exec(o.admin, 'hr.self.payslip.dispute', { receiptId: adminRec.id, reason: 'Kiểm tra lại phụ cấp kỳ 11/2026' });

    await expect(
      o.exec(o.admin, 'hr.payslip.dispute.resolve', { receiptId: adminRec.id, resolutionNote: 'Tự chốt' }),
    ).rejects.toMatchObject({
      code: 'HR_PAYSLIP_DISPUTE_SELF_RESOLVE_FORBIDDEN',
      status: 403,
    });

    // Direct SQL UPDATE as the same admin must also be rejected by `payslip_receipt_write_guard`.
    const sqlClient = await appPool.connect();
    try {
      await sqlClient.query('BEGIN');
      await enterUser(sqlClient, o.admin, o.orgId);
      await expect(
        sqlClient.query(
          `UPDATE ludy_hr.payslip_receipt
              SET status = 'confirmed',
                  confirmed_at = pg_catalog.now(),
                  resolved_by = $3,
                  resolved_at = pg_catalog.now(),
                  resolution_note = 'Tự chốt SQL'
            WHERE org_id = $1 AND id = $2`,
          [o.orgId, adminRec.id, o.admin],
        ),
      ).rejects.toMatchObject({ code: '42501' });
      await sqlClient.query('ROLLBACK');
    } finally {
      sqlClient.release();
    }

    // Even after unlinking `empAdmin`, the admin who filed the dispute (`disputed_by`) still cannot resolve it (app + DB trigger).
    await o.exec(o.owner, 'hr.payroll.employee.link_member', { employeeId: empAdmin, userId: null }, asMfa(o.owner));
    await expect(
      o.exec(o.admin, 'hr.payslip.dispute.resolve', { receiptId: adminRec.id, resolutionNote: 'Tự chốt sau gỡ liên kết' }),
    ).rejects.toMatchObject({
      code: 'HR_PAYSLIP_DISPUTE_SELF_RESOLVE_FORBIDDEN',
      status: 403,
    });
    const relinkSqlClient = await appPool.connect();
    try {
      await relinkSqlClient.query('BEGIN');
      await enterUser(relinkSqlClient, o.admin, o.orgId);
      await expect(
        relinkSqlClient.query(
          `UPDATE ludy_hr.payslip_receipt
              SET status = 'confirmed',
                  confirmed_at = pg_catalog.now(),
                  resolved_by = $3,
                  resolved_at = pg_catalog.now(),
                  resolution_note = 'Tự chốt SQL sau gỡ liên kết'
            WHERE org_id = $1 AND id = $2`,
          [o.orgId, adminRec.id, o.admin],
        ),
      ).rejects.toMatchObject({ code: '42501' });
      await relinkSqlClient.query('ROLLBACK');
    } finally {
      relinkSqlClient.release();
    }

    // Another admin/owner can resolve the admin's dispute cleanly.
    const ownerResolved = await o.exec<HrPayslipReceiptView>(o.owner, 'hr.payslip.dispute.resolve', {
      receiptId: adminRec.id,
      resolutionNote: 'Chủ doanh nghiệp đã đối chiếu và chốt',
    });
    expect(ownerResolved.status).toBe('confirmed');
    expect(ownerResolved.resolvedBy).toBe(o.owner);

    // 3. `explainSelfPayslip` calls `reads.authorize` strictly once (no double authorize).
    const lineA = runNov.sheet.lines.find((l) => l.employeeId === empA && l.kind === 'pay')!;
    let authorizeCalls = 0;
    const countingReads: SelfPayrollExplainReads = {
      authorize: async () => {
        authorizeCalls += 1;
        return o.query(o.staffA, 'hr.self.request_draft.context', {});
      },
      isAiStopped: async () => (await o.query<{ aiStopped: boolean }>(o.staffA, 'hr.self.ai_status', {})).aiStopped,
      payslip: (lineId) => o.query<HrPayslip>(o.staffA, 'hr.self.payslip.get', { lineId }),
    };
    const explainAi: PayrollExplainAi = {
      reader: {
        payrollExplain: async () => ({ kind: 'text', text: 'Phiếu lương tháng 11 không thay đổi.' }),
      },
      budget: new DraftBudget({ perUserPerMinute: 5, perOrgPerMinute: 20 }),
    };
    const explained = await explainSelfPayslip(explainAi, countingReads, o.orgId, o.staffA, lineA.id, 'vi');
    expect(explained.ai).toBe('used');
    expect(authorizeCalls).toBe(1);

    authorizeCalls = 0;
    const explainedOff = await explainSelfPayslip({ reader: null, budget: explainAi.budget }, countingReads, o.orgId, o.staffA, lineA.id, 'vi');
    expect(explainedOff).toEqual({ ai: 'off', text: null });
    expect(authorizeCalls).toBe(1);

    // 4. Batched linked note reads in `selfPolicyList` (shared notes returned, private note hidden, title-only handled).
    const note1 = await o.exec<NoteWritten>(o.owner, 'notes.note.create', {
      title: 'Nội quy A',
      body: 'Nội dung A',
      visibility: 'org',
    });
    const note2 = await o.exec<NoteWritten>(o.owner, 'notes.note.create', {
      title: 'Nội quy B',
      body: 'Nội dung B',
      visibility: 'org',
    });
    const noteToPrivatize = await o.exec<NoteWritten>(o.owner, 'notes.note.create', {
      title: 'Nội quy C',
      body: 'Nội dung C bí mật sau khi ẩn',
      visibility: 'org',
    });
    await o.exec(o.owner, 'hr.policy.publish', { noteId: note1.noteId, policyVersion: 'v1' });
    await o.exec(o.owner, 'hr.policy.publish', { noteId: note2.noteId, policyVersion: 'v1' });
    await o.exec(o.owner, 'hr.policy.publish', { noteId: noteToPrivatize.noteId, policyVersion: 'v1' });
    await o.exec(o.owner, 'hr.policy.publish', { policyTitle: 'Quy chế không gắn ghi chú', policyVersion: 'v1' });
    await o.exec(o.owner, 'notes.note.set_visibility', { noteId: noteToPrivatize.noteId, visibility: 'private' });

    const policies = await o.query<HrSelfPolicyAcknowledgementView[]>(o.staffA, 'hr.self.policy.acknowledgement.list', {});
    expect(policies).toHaveLength(4);
    const byTitle = new Map(policies.map((p) => [p.policyTitle, p]));
    expect(byTitle.get('Nội quy A')).toMatchObject({ noteBody: 'Nội dung A', noteAvailable: true });
    expect(byTitle.get('Nội quy B')).toMatchObject({ noteBody: 'Nội dung B', noteAvailable: true });
    expect(byTitle.get('Nội quy C')).toMatchObject({ noteBody: null, noteAvailable: false });
    expect(byTitle.get('Quy chế không gắn ghi chú')).toMatchObject({ noteId: null, noteBody: null, noteAvailable: false });

    // 5. DB BEFORE INSERT guards, CHECK constraint, and dropped redundant index.
    const idxRows = await adminPool.query<{ indexname: string }>(
      `SELECT indexname FROM pg_catalog.pg_indexes WHERE schemaname = 'ludy_hr' AND indexname = 'payslip_receipt_entity_org_idx'`,
    );
    expect(idxRows.rows).toHaveLength(0);

    const chkRows = await adminPool.query<{ conname: string }>(
      `SELECT conname FROM pg_catalog.pg_constraint
        WHERE conrelid = 'ludy_hr.policy_acknowledgement'::regclass
          AND conname = 'policy_acknowledgement_status_ack_at_chk'`,
    );
    expect(chkRows.rows).toHaveLength(1);

    const openRunDec = await o.exec<HrRunWritten>(o.owner, 'hr.payroll.run.open', { month: '2026-12' });
    const guardClient = await appPool.connect();
    try {
      await guardClient.query('BEGIN');
      await enterUser(guardClient, o.owner, o.orgId);
      await expect(
        guardClient.query(
          `INSERT INTO ludy_hr.payslip_receipt (org_id, run_id, employee_id, status)
           VALUES ($1, $2, $3, 'confirmed')`,
          [o.orgId, openRunDec.runId, empAdmin],
        ),
      ).rejects.toMatchObject({ code: '23514' });
      await guardClient.query('ROLLBACK');

      await guardClient.query('BEGIN');
      await enterUser(guardClient, o.owner, o.orgId);
      await expect(
        guardClient.query(
          `INSERT INTO ludy_hr.payslip_receipt (org_id, run_id, employee_id, status, viewed_at)
           VALUES ($1, $2, $3, 'published', pg_catalog.now())`,
          [o.orgId, openRunDec.runId, empAdmin],
        ),
      ).rejects.toMatchObject({ code: '23514' });
      await guardClient.query('ROLLBACK');

      await guardClient.query('BEGIN');
      await enterUser(guardClient, o.owner, o.orgId);
      await expect(
        guardClient.query(
          `INSERT INTO ludy_hr.policy_acknowledgement (org_id, employee_id, policy_title, policy_version, status, acknowledged_at)
           VALUES ($1, $2, 'Chèn trực tiếp', 'v1', 'acknowledged', pg_catalog.now())`,
          [o.orgId, empAdmin],
        ),
      ).rejects.toMatchObject({ code: '23514' });
      await guardClient.query('ROLLBACK');
    } finally {
      guardClient.release();
    }

    // CHECK constraint holds independently of triggers: update a valid pending row in an admin tx (`v_actor IS NULL`, bypassing write_guard).
    const checkClient = await adminPool.connect();
    try {
      const leId = (
        await checkClient.query<{ legal_entity_id: string }>(
          `SELECT legal_entity_id FROM ludy_hr.payroll_employee WHERE org_id = $1 AND id = $2`,
          [o.orgId, empAdmin],
        )
      ).rows[0]!.legal_entity_id;

      await checkClient.query('BEGIN');
      const seededId = (
        await checkClient.query<{ id: string }>(
          `INSERT INTO ludy_hr.policy_acknowledgement (org_id, legal_entity_id, employee_id, policy_title, policy_version, status, acknowledged_at)
           VALUES ($1, $2, $3, 'Check seed', 'v1', 'pending', NULL)
           RETURNING id`,
          [o.orgId, leId, empAdmin],
        )
      ).rows[0]!.id;

      await checkClient.query('SAVEPOINT chk1');
      await expect(
        checkClient.query(
          `UPDATE ludy_hr.policy_acknowledgement SET status = 'acknowledged', acknowledged_at = NULL WHERE org_id = $1 AND id = $2`,
          [o.orgId, seededId],
        ),
      ).rejects.toMatchObject({ code: '23514', constraint: 'policy_acknowledgement_status_ack_at_chk' });
      await checkClient.query('ROLLBACK TO SAVEPOINT chk1');

      await checkClient.query('SAVEPOINT chk2');
      await expect(
        checkClient.query(
          `UPDATE ludy_hr.policy_acknowledgement SET status = 'pending', acknowledged_at = pg_catalog.now() WHERE org_id = $1 AND id = $2`,
          [o.orgId, seededId],
        ),
      ).rejects.toMatchObject({ code: '23514', constraint: 'policy_acknowledgement_status_ack_at_chk' });
      await checkClient.query('ROLLBACK TO SAVEPOINT chk2');

      await checkClient.query('ROLLBACK');
    } finally {
      checkClient.release();
    }
    expect(runOct.runId).toBeTruthy();
  });
});
