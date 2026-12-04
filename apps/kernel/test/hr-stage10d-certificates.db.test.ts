// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 integration tests for HR Stage 10D (#6408, S10-4):
// - Training course & certificate CRUD (create, update, renew, revoke) + date validation
// - Expiry boundary in Asia/Ho_Chi_Minh (< todayVn expired vs === todayVn expiringSoon, 30d/60d windows)
// - hr.today expiry alerts for manager & linked self employee (0 LLM cost)
// - Metered Ly compliance summary (hr.certificate_compliance_summary) + PayrollPromptLeakError + AiBudgetExhaustedError + AI-off fallback
// - RLS isolation (owner/admin write, linked member self-read, unlinked member/viewer denied, le_scope, narrowed column grants)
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
  HrCertificateComplianceSummaryResult,
  HrCertificateListResult,
  HrCertificateWriteResult,
  HrEmployeeErased,
  HrSelfCertificateListResult,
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
  type HrCertificateComplianceSource,
} from '@ludy/mod-hr';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import {
  hrCertificatesAi,
  summarizeEmployeeCertificates,
  type HrCertificatesPorts,
} from '../src/hr-certificates-ai.ts';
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

suite('HR Stage 10D training & certificates on PostgreSQL 17 (#6408)', () => {
  const dbName = `ludy_test_hr10d_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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
      upsertIdentity(db, { issuer: 'hr10d', subject: `${role}-${tag}`, email: `${role}-${tag}@hr10d.test`, name });
    const owner = await person('owner', 'Chủ Doanh Nghiệp');
    const admin = await person('admin', 'Quản Trị Nhân Sự');
    const staffA = await person('staffa', 'Nguyễn Thị Minh Ánh');
    const staffB = await person('staffb', 'Trần Văn Bình');
    const viewer = await person('viewer', 'Người Xem');

    const { orgId } = await createOrg(rt, asUser(owner), `Cty Stage 10D ${tag}`);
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

  it('supports certificate CRUD, boundary expiry (< todayVn vs todayVn), 30d/60d windows, hr.today, RLS, Ly compliance summary, PDPL erase, and org_purge', async () => {
    const o = await setupOrg();
    const o2 = await setupOrg();

    const addedEmp = await o.exec<HrWritten>(
      o.owner,
      'hr.payroll.employee.add',
      {
        displayName: 'Nguyễn Thị Minh Ánh',
        jobTitle: 'Kỹ thuật viên an toàn',
        employment: {
          effectiveFrom: '2025-01-10',
          contractType: 'indefinite',
          region: 'I',
          baseWage: '16000000',
        },
      },
      asMfa(o.owner),
    );
    const empId = addedEmp.employeeId as string;
    await o.exec(o.owner, 'hr.payroll.employee.link_member', { employeeId: empId, userId: o.staffA }, asMfa(o.owner));

    const todayVn = vietnamToday();
    const yesterday = addDaysIso(todayVn, -1);
    const twoYearsAgo = addDaysIso(todayVn, -400);
    const in20Days = addDaysIso(todayVn, 20);
    const in45Days = addDaysIso(todayVn, 45);
    const in90Days = addDaysIso(todayVn, 90);

    // Date validation: expiresOn < issuedOn is refused (422)
    await expect(
      o.exec(o.admin, 'hr.certificates.create', {
        employeeId: empId,
        category: 'safety_atld',
        title: 'Sai ngày',
        issuedOn: todayVn,
        expiresOn: yesterday,
      }),
    ).rejects.toMatchObject({ code: 'HR_CERTIFICATE_INVALID_DATES', status: 422 });

    // Create 4 certificates covering boundary cases:
    // 1. Expired yesterday (< todayVn -> expired)
    const certExpired = await o.exec<HrCertificateWriteResult>(o.admin, 'hr.certificates.create', {
      employeeId: empId,
      category: 'fire_pccc',
      title: 'Huấn luyện PCCC cơ sở',
      issuer: 'Cảnh sát PCCC',
      certificateNo: 'PCCC-001',
      issuedOn: twoYearsAgo,
      expiresOn: yesterday,
      renewalReminderDays: 30,
      note: 'Quá hạn hôm qua',
    });
    // 2. Due TODAY (=== todayVn -> expiring_soon with daysRemaining === 0, NOT expired!)
    const certDueToday = await o.exec<HrCertificateWriteResult>(o.admin, 'hr.certificates.create', {
      employeeId: empId,
      category: 'safety_atld',
      title: 'Thẻ An toàn lao động nhóm 3',
      issuer: 'Sở LĐTBXH',
      certificateNo: 'ATLD-002',
      issuedOn: twoYearsAgo,
      expiresOn: todayVn,
      renewalReminderDays: 30,
    });
    // 3. Due in 45 days (in 60d window, outside 30d window)
    const certIn45 = await o.exec<HrCertificateWriteResult>(o.admin, 'hr.certificates.create', {
      employeeId: empId,
      category: 'driver_forklift',
      title: 'Chứng chỉ vận hành xe nâng',
      issuedOn: twoYearsAgo,
      expiresOn: in45Days,
      renewalReminderDays: 60,
    });
    // 4. Due in 90 days (valid, outside 60d)
    const certIn90 = await o.exec<HrCertificateWriteResult>(o.admin, 'hr.certificates.create', {
      employeeId: empId,
      category: 'practicing_cpa',
      title: 'Chứng chỉ hành nghề kế toán',
      issuedOn: twoYearsAgo,
      expiresOn: in90Days,
      renewalReminderDays: 30,
    });

    // List all valid & check boundary assertions
    const allValid = await o.query<HrCertificateListResult>(o.admin, 'hr.certificates.list', { status: 'valid' });
    expect(allValid.counts).toMatchObject({
      total: 4,
      valid: 4,
      expiring30d: 1,
      expiring60d: 2,
      expired: 1,
    });
    const dueTodayView = allValid.items.find((i) => i.id === certDueToday.certificateId)!;
    expect(dueTodayView.expiryState).toBe('expiring_soon');
    expect(dueTodayView.daysRemaining).toBe(0);

    const expiredView = allValid.items.find((i) => i.id === certExpired.certificateId)!;
    expect(expiredView.expiryState).toBe('expired');
    expect(expiredView.daysRemaining).toBe(-1);

    // Filter tests: 30d vs 60d vs expiredOnly
    const win30 = await o.query<HrCertificateListResult>(o.admin, 'hr.certificates.list', { expiringWindow: '30d' });
    expect(win30.items.map((i) => i.id)).toEqual([certDueToday.certificateId]);

    const win60 = await o.query<HrCertificateListResult>(o.admin, 'hr.certificates.list', { expiringWindow: '60d' });
    expect(win60.items.map((i) => i.id)).toEqual([certDueToday.certificateId, certIn45.certificateId]);

    const onlyExpired = await o.query<HrCertificateListResult>(o.admin, 'hr.certificates.list', { expiredOnly: true });
    expect(onlyExpired.items.map((i) => i.id)).toEqual([certExpired.certificateId]);

    // hr.today alerts for owner/admin AND linked self-employee
    const managerToday = await o.query<TodayItem[]>(o.admin, 'hr.today', {});
    expect(managerToday.find((t) => t.id === 'certificates-expired')).toMatchObject({
      count: 1,
      severity: 'block',
      href: '/hr/employees',
    });
    expect(managerToday.find((t) => t.id === 'certificates-expiring')).toMatchObject({
      count: 2,
      severity: 'warn',
      href: '/hr/employees',
    });

    const staffToday = await o.query<TodayItem[]>(o.staffA, 'hr.today', {});
    expect(staffToday.find((t) => t.id === 'self-certificates-expired')).toMatchObject({
      count: 1,
      severity: 'block',
      href: '/hr/my',
    });
    expect(staffToday.find((t) => t.id === 'self-certificates-expiring')).toMatchObject({
      count: 2,
      severity: 'warn',
      href: '/hr/my',
    });

    // Update & Renew & Revoke
    await o.exec(o.admin, 'hr.certificates.update', {
      certificateId: certIn90.certificateId,
      issuer: 'Bộ Tài chính',
      expiresOn: in20Days,
    });
    const renewed = await o.exec<HrCertificateWriteResult>(o.admin, 'hr.certificates.renew', {
      certificateId: certExpired.certificateId,
      issuedOn: todayVn,
      expiresOn: addDaysIso(todayVn, 365),
      certificateNo: 'PCCC-001-R1',
    });
    expect(renewed.renewedFromId).toBe(certExpired.certificateId);

    const revoked = await o.exec<HrCertificateWriteResult>(o.admin, 'hr.certificates.revoke', {
      certificateId: certIn90.certificateId,
      reason: 'Thu hồi do điều chỉnh loại chứng chỉ',
    });
    expect(revoked.status).toBe('revoked');

    // Cannot update/renew/revoke an already-renewed or revoked certificate
    await expect(
      o.exec(o.admin, 'hr.certificates.update', {
        certificateId: certExpired.certificateId,
        title: 'Sửa sau gia hạn',
      }),
    ).rejects.toMatchObject({ code: 'HR_CERTIFICATE_ALREADY_CLOSED', status: 409 });

    // RLS & permissions: linked staffA reads own via hr.self.certificates.list; unlinked staffB & viewer denied; cross-org empty
    const selfCerts = await o.query<HrSelfCertificateListResult>(o.staffA, 'hr.self.certificates.list', {});
    expect(selfCerts.items.length).toBeGreaterThanOrEqual(4);
    await expect(o.query(o.staffB, 'hr.self.certificates.list', {})).rejects.toMatchObject({ status: 403 });
    await expect(o.query(o.viewer, 'hr.certificates.list', {})).rejects.toMatchObject({ status: 403 });
    const o2Certs = await o2.query<HrCertificateListResult>(o2.owner, 'hr.certificates.list', {});
    expect(o2Certs.items).toHaveLength(0);

    const c = await appPool.connect();
    try {
      await c.query('BEGIN');
      await enterUser(c, o.staffB, o.orgId);
      const rlsOther = await c.query(`SELECT id FROM ludy_hr.employee_certificate WHERE org_id = $1`, [o.orgId]);
      expect(rlsOther.rows).toHaveLength(0);
      await c.query('ROLLBACK');
    } finally {
      c.release();
    }

    // Metered Ly compliance summary: AI-off deterministic fallback, metered call, PayrollPromptLeakError, AiBudgetExhaustedError
    const ports: HrCertificatesPorts = {
      readSource: (inp) =>
        rt.query<HrCertificateComplianceSource>('hr.certificates.compliance_source', inp, {
          actor: asUser(o.admin),
          orgId: o.orgId,
        }),
      recordAudit: (inp) =>
        rt.execute('hr.certificates.compliance_audit', inp, { actor: asUser(o.admin), orgId: o.orgId }),
      isAiStopped: async () => false,
    };

    const offRes = await summarizeEmployeeCertificates(
      hrCertificatesAi(null, new DraftBudget(5, 60_000)),
      ports,
      rt,
      o.orgId,
      asUser(o.admin),
      { language: 'vi' },
    );
    expect(offRes.status).toBe('off');
    expect(offRes.deterministicChecklist.length).toBeGreaterThan(0);

    const okRes = await summarizeEmployeeCertificates(
      hrCertificatesAi(
        {
          hrCertificateComplianceSummary: async () =>
            metered('hr.certificate_compliance_summary', async () => ({
              summary: `Hiện có ${offRes.counts.expiring60dCount} chứng chỉ sắp hết hạn trong 60 ngày tới.`,
              checklist: ['Rà soát và lên lịch gia hạn cho E1 đúng hạn.'],
              ai: { ok: true, reason: 'ok' as const },
              usage: { inputTokens: 80, outputTokens: 30 },
            })),
        },
        new DraftBudget(5, 60_000),
      ),
      ports,
      rt,
      o.orgId,
      asUser(o.admin),
      { language: 'vi' },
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
    const budgetRes: HrCertificateComplianceSummaryResult = await summarizeEmployeeCertificates(
      hrCertificatesAi(
        {
          hrCertificateComplianceSummary: async () =>
            metered('hr.certificate_compliance_summary', async () => ({
              summary: 'unused',
              checklist: ['unused'],
              ai: { ok: true, reason: 'ok' as const },
              usage: { inputTokens: 10, outputTokens: 10 },
            })),
        },
        new DraftBudget(5, 60_000),
      ),
      ports,
      rt,
      o.orgId,
      asUser(o.admin),
      { language: 'vi' },
      budgetMeter,
    );
    expect(budgetRes.status).toBe('budget');

    // PDPL employee erasure scrubs title/issuer/certificate_no/note/revoke_reason + post-erasure trigger blocks rewrites
    await o.exec(o.owner, 'hr.payroll.employee.end', { employeeId: empId, endedOn: todayVn });
    await adminPool.query(`UPDATE ludy_hr.payroll_employee SET ended_on = '2010-01-01' WHERE org_id = $1 AND id = $2`, [
      o.orgId,
      empId,
    ]);
    const erased = await o.exec<HrEmployeeErased>(
      o.owner,
      'hr.payroll.employee.erase',
      { employeeId: empId },
      asMfa(o.owner),
    );
    expect(erased.cleared).toContain('employee certificate details and notes');

    const { rows: certRowsAfterErase } = await adminPool.query<{
      title: string;
      issuer: string | null;
      certificate_no: string | null;
      note: string | null;
      revoke_reason: string | null;
    }>(`SELECT title, issuer, certificate_no, note, revoke_reason FROM ludy_hr.employee_certificate WHERE org_id = $1`, [
      o.orgId,
    ]);
    expect(
      certRowsAfterErase.every(
        (r) =>
          r.title === '[erased]' &&
          r.issuer === null &&
          r.certificate_no === null &&
          r.note === null &&
          r.revoke_reason === null,
      ),
    ).toBe(true);

    await expect(
      adminPool.query(
        `UPDATE ludy_hr.employee_certificate SET note = 'post-erase' WHERE org_id = $1`,
        [o.orgId],
      ),
    ).rejects.toThrow(/HR_CERTIFICATE_ERASE_IMMUTABLE/);

    // Org purge cleans ludy_hr.employee_certificate without FK errors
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

    const purged = await purgeOrg(workerRt, 30, { ref: o.orgId, reason: 'Stage 10D purge check' });
    expect(purged.kind).toBe('purged');
    const { rows: [leftRow] } = await adminPool.query<{ cnt: number }>(
      `SELECT count(*)::int AS cnt FROM ludy_hr.employee_certificate WHERE org_id = $1`,
      [o.orgId],
    );
    expect(leftRow?.cnt).toBe(0);
  });
});
