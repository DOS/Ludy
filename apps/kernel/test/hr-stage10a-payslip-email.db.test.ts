// SPDX-License-Identifier: AGPL-3.0-only
// Stage 10A DB integration tests (#2539 S10-1) on real PostgreSQL 17:
// 1. Link-only PDPL-safe payslip email queueing (`hr.payslip.email.send`), draft gating, RBAC, and missing/suppressed email handling.
// 2. Worker mail rendering & delivery settlement (`runMailJob` + `hr.payslip.email_settle`), idempotent resend protection, and failed resend.
// 3. Cross-tenant & `le_scope` isolation, direct SQL write-guard enforcement, and zero salary/PII leakage in mail or audit events.
// 4. Metered `Ly` delivery-readiness summary (`hr.payslip_delivery_summary`) with P1 pseudonymization, `forbiddenNames`, budget exhaustion, and AI-off fallback.
// 5. PDPL erasure (`hr.payroll.employee.erase`) scrubs delivery metadata cleanly, and `org_purge` deletes `ludy_hr.payslip_email_delivery` in FK-safe order.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  AiBudgetExhaustedError,
  PayrollPromptLeakError,
  type AiMeter,
} from '@ludy/agent';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type {
  HrPayslipDeliverySummaryResult,
  HrPayslipEmailListResult,
  HrPayslipEmailSendResult,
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
  sha256Hex,
  type BlobStore,
} from '@ludy/kernel-runtime';
import type { MailProvider, OutboundMail, SendResult } from '@ludy/mail';
import { hrCommands, hrQueries, type HrPayslipDeliveryAiSource } from '@ludy/mod-hr';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import {
  hrPayslipDeliveryAi,
  summarizePayslipDelivery,
  type HrPayslipDeliveryPorts,
} from '../src/hr-payslip-delivery-ai.ts';
import { runMailJob } from '../src/mail-queue.ts';
import { MAIL_TEMPLATES } from '../src/mail-templates.ts';
import { orgPurgeCommand, purgeOrg } from '../src/org-purge.ts';
import { createSessionStatusSource } from '../src/sessions.ts';
import { enterUser } from './context-token.ts';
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

suite('HR Stage 10A payslip email delivery (#2539 S10-1)', () => {
  const dbName = `ludy_test_hr10a_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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
        issuer: 'hr10a',
        subject: `${role}-${tag}`,
        email: `${role}-${tag}@hr10a.test`,
        name,
      });
    const owner = await person('owner', 'Chủ Doanh Nghiệp');
    const admin = await person('admin', 'Quản Trị Nhân Sự');
    const staffA = await person('staffa', 'Nguyễn Văn An');
    const staffB = await person('staffb', 'Trần Thị Bình');
    const staffSuppressed = await person('suppressed', 'Lê Văn Chặn');
    const viewer = await person('viewer', 'Người Xem');

    const { orgId } = await createOrg(rt, asUser(owner), `Cty Stage 10A ${tag}`);
    const tenant = (
      await adminPool.query<{ slug: string }>(`SELECT slug FROM ludy_kernel.tenant WHERE org_id = $1`, [orgId])
    ).rows[0]!;
    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'member'), ($1, $5, 'member'), ($1, $6, 'viewer')`,
      [orgId, admin, staffA, staffB, staffSuppressed, viewer],
    );

    const exec = <T>(
      userId: string,
      command: string,
      input: unknown,
      actorOverride?: ReturnType<typeof asMfa>,
    ) => rt.execute<T>(command, input, { actor: actorOverride ?? asUser(userId), orgId });
    const query = <T>(userId: string, q: string, input: unknown) =>
      rt.query<T>(q, input, { actor: asUser(userId), orgId });

    return {
      orgId,
      slug: tenant.slug,
      tag,
      owner,
      admin,
      staffA,
      staffB,
      staffSuppressed,
      suppressedEmail: `suppressed-${tag}@hr10a.test`,
      staffAEmail: `staffa-${tag}@hr10a.test`,
      staffBEmail: `staffb-${tag}@hr10a.test`,
      viewer,
      exec,
      query,
    };
  }

  const mockMailer = (answers: SendResult[]) => {
    const sent: OutboundMail[] = [];
    const mailer: MailProvider = {
      name: 'resend',
      enabled: true,
      sendRetrySafety: 'idempotent',
      send: async (mail) => {
        sent.push(mail);
        return answers.shift() ?? { status: 'accepted', providerMessageId: `em_${randomUUID()}` };
      },
    };
    return { mailer, sent };
  };

  const runEmail = (orgId: string, messageId: string, mailer: MailProvider) =>
    runMailJob(
      {
        runtime: workerRt,
        mailer,
        templates: MAIL_TEMPLATES,
        publicUrl: 'https://app.ludy.test',
        bounceDomain: null,
        sleep: async () => {},
      },
      { orgId, messageId },
    );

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

  it('covers link-only PDPL-safe email delivery, worker settle, RLS/le_scope/guards, Ly summary, PDPL erase, and org_purge', async () => {
    const o = await setupOrg();
    const o2 = await setupOrg();

    const addEmp = async (displayName: string, userId: string | null, wage: string) => {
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
      if (userId) {
        await o.exec(o.owner, 'hr.payroll.employee.link_member', { employeeId, userId }, asMfa(o.owner));
      }
      return employeeId as string;
    };

    const empA = await addEmp('Nguyễn Văn An', o.staffA, '15840000');
    const empB = await addEmp('Trần Thị Bình', o.staffB, '12450000');
    const empSuppressed = await addEmp('Lê Văn Chặn', o.staffSuppressed, '11200000');
    const empNoEmail = await addEmp('Phạm Không Email', null, '9850000');

    // 1. Open draft run and verify send is refused before approval; non-managers & non-system actors are refused.
    const opened = await o.exec<HrRunWritten>(o.owner, 'hr.payroll.run.open', { month: '2026-11' });
    await expect(o.exec(o.owner, 'hr.payslip.email.send', { runId: opened.runId })).rejects.toMatchObject({
      code: 'HR_RUN_NOT_APPROVED',
      status: 409,
    });
    await expect(o.exec(o.staffA, 'hr.payslip.email.send', { runId: opened.runId })).rejects.toMatchObject({
      code: 'FORBIDDEN',
      status: 403,
    });
    await expect(o.exec(o.viewer, 'hr.payslip.email.send', { runId: opened.runId })).rejects.toMatchObject({
      code: 'FORBIDDEN',
      status: 403,
    });
    await expect(o.query(o.staffA, 'hr.payslip.email.list', { runId: opened.runId })).rejects.toMatchObject({
      code: 'FORBIDDEN',
      status: 403,
    });
    await expect(o.query(o.staffA, 'hr.payslip.email.ai_source', { runId: opened.runId })).rejects.toMatchObject({
      code: 'FORBIDDEN',
      status: 403,
    });
    await expect(
      o.exec(o.owner, 'hr.payslip.email_settle', { mailId: randomUUID(), outcome: 'sent' }),
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
      status: 403,
    });

    // Approve run and suppress staffSuppressed's address before sending.
    const sheet = await o.query<HrRunSheet>(o.owner, 'hr.payroll.run.sheet', { runId: opened.runId });
    await o.exec(
      o.owner,
      'hr.payroll.run.approve',
      { runId: opened.runId, fingerprint: sheet.fingerprint, acceptFlags: true },
      asMfa(o.owner),
    );
    await o.exec(o.owner, 'kernel.mail.suppression.add', { email: o.suppressedEmail, scope: 'all' });

    const initialList = await o.query<HrPayslipEmailListResult>(o.admin, 'hr.payslip.email.list', {
      runId: opened.runId,
    });
    expect(initialList.summary).toMatchObject({
      totalEligible: 4,
      readyToSend: 3,
      queued: 0,
      sent: 0,
      failed: 0,
      skippedNoEmail: 1,
    });

    // 2. Send payslip notifications: queues empA + empB, suppresses empSuppressed, skips empNoEmail.
    const send1 = await o.exec<HrPayslipEmailSendResult>(o.admin, 'hr.payslip.email.send', {
      runId: opened.runId,
      noticeKind: 'payslip',
    });
    expect(send1).toEqual({
      runId: opened.runId,
      noticeKind: 'payslip',
      queuedCount: 2,
      skippedAlreadySentCount: 0,
      skippedInFlightCount: 0,
      skippedFailedCount: 0,
      skippedNoEmailCount: 1,
      suppressedCount: 1,
    });

    // Immediate second call avoids duplicate queued sends.
    const sendDup = await o.exec<HrPayslipEmailSendResult>(o.admin, 'hr.payslip.email.send', {
      runId: opened.runId,
      noticeKind: 'payslip',
    });
    expect(sendDup.queuedCount).toBe(0);
    expect(sendDup.skippedInFlightCount).toBe(2);

    const listQueued = await o.query<HrPayslipEmailListResult>(o.admin, 'hr.payslip.email.list', {
      runId: opened.runId,
    });
    const rowA = listQueued.rows.find((r) => r.employeeId === empA)!;
    const rowB = listQueued.rows.find((r) => r.employeeId === empB)!;
    const rowNoEmail = listQueued.rows.find((r) => r.employeeId === empNoEmail)!;
    const rowSuppressed = listQueued.rows.find((r) => r.employeeId === empSuppressed)!;
    expect(rowA.status).toBe('queued');
    expect(rowB.status).toBe('queued');
    expect(rowNoEmail.status).toBe('skipped_no_email');
    expect(rowSuppressed.status).toBe('failed');
    expect(rowSuppressed.errorCode).toBe('MAIL_SUPPRESSED');
    expect(rowA.recipientHint).toContain('***@');
    expect(rowA.recipientHint).not.toBe(o.staffAEmail);

    // 3. Deliver empB with failure, verify resendFailed=false skips it, resendFailed=true re-queues it, and success settles sent.
    const failMailer = mockMailer([{ status: 'rejected', error: 'bad_request', code: 'smtp_550' }]);
    expect(await runEmail(o.orgId, rowB.mailMessageId!, failMailer.mailer)).toMatchObject({
      action: 'recorded',
      outcome: 'failed',
      code: 'SMTP_550',
    });

    const listAfterFail = await o.query<HrPayslipEmailListResult>(o.admin, 'hr.payslip.email.list', {
      runId: opened.runId,
    });
    expect(listAfterFail.rows.find((r) => r.employeeId === empB)).toMatchObject({
      status: 'failed',
      errorCode: 'SMTP_550',
    });

    const skipFailed = await o.exec<HrPayslipEmailSendResult>(o.admin, 'hr.payslip.email.send', {
      runId: opened.runId,
      resendFailed: false,
    });
    expect(skipFailed.queuedCount).toBe(0);
    expect(skipFailed.skippedInFlightCount).toBe(1);
    expect(skipFailed.skippedFailedCount).toBe(2);

    // Lift suppression on empSuppressed so retry queues both empB & empSuppressed.
    await o.exec(o.owner, 'kernel.mail.suppression.lift', {
      email: o.suppressedEmail,
      scope: 'all',
      reason: 'Nhân viên xác nhận nhận email trở lại',
    });
    const retrySend = await o.exec<HrPayslipEmailSendResult>(o.admin, 'hr.payslip.email.send', {
      runId: opened.runId,
      resendFailed: true,
    });
    expect(retrySend.queuedCount).toBe(2);

    const listAfterRetry = await o.query<HrPayslipEmailListResult>(o.admin, 'hr.payslip.email.list', {
      runId: opened.runId,
    });
    const newMailB = listAfterRetry.rows.find((r) => r.employeeId === empB)!.mailMessageId!;
    const newMailSuppressed = listAfterRetry.rows.find((r) => r.employeeId === empSuppressed)!.mailMessageId!;
    expect(newMailB).not.toBe(rowB.mailMessageId);

    const okMailer = mockMailer([
      { status: 'accepted', providerMessageId: 'msg_10a_a' },
      { status: 'accepted', providerMessageId: 'msg_10a_b' },
      { status: 'accepted', providerMessageId: 'msg_10a_c' },
    ]);
    expect(await runEmail(o.orgId, rowA.mailMessageId!, okMailer.mailer)).toEqual({
      action: 'recorded',
      outcome: 'sent',
      code: null,
    });
    expect(await runEmail(o.orgId, newMailB, okMailer.mailer)).toEqual({
      action: 'recorded',
      outcome: 'sent',
      code: null,
    });
    expect(await runEmail(o.orgId, newMailSuppressed, okMailer.mailer)).toEqual({
      action: 'recorded',
      outcome: 'sent',
      code: null,
    });

    // Strict PDPL check: zero salary figures, net/gross/PIT/BHXH amounts, employee names, or attachments in sent emails.
    expect(okMailer.sent).toHaveLength(3);
    const forbiddenPayrollTokens = [
      '15840000',
      '15,840,000',
      '15.840.000',
      '12450000',
      '12,450,000',
      '12.450.000',
      '11200000',
      '9850000',
      'Nguyễn Văn An',
      'Trần Thị Bình',
      'Lê Văn Chặn',
    ];
    for (const line of sheet.lines) {
      if (!line.figures) continue;
      for (const amt of [line.figures.gross, line.figures.net, line.figures.pit, line.figures.employeeInsurance]) {
        const clean = amt?.replace(/\.00$/, '');
        if (clean && Number(clean) > 0) {
          forbiddenPayrollTokens.push(clean);
        }
      }
    }
    for (const outbound of okMailer.sent) {
      const rendered = `${outbound.subject}\n${outbound.text}\n${outbound.html}`;
      expect(rendered).toContain(`/o/${o.slug}/hr/my?runId=${opened.runId}`);
      expect(rendered).toContain('2026-11');
      expect(outbound.attachments ?? []).toEqual([]);
      for (const token of forbiddenPayrollTokens) {
        expect(rendered).not.toContain(token);
      }
    }

    const listSent = await o.query<HrPayslipEmailListResult>(o.admin, 'hr.payslip.email.list', {
      runId: opened.runId,
    });
    expect(listSent.summary).toEqual({
      totalEligible: 4,
      readyToSend: 0,
      queued: 0,
      sent: 3,
      failed: 0,
      skippedNoEmail: 1,
    });
    expect(listSent.rows.find((r) => r.employeeId === empA)).toMatchObject({
      status: 'sent',
      providerMessageId: 'msg_10a_a',
      errorCode: null,
    });

    // Already-sent rows are never re-sent even with resendFailed=true.
    const sendAfterAll = await o.exec<HrPayslipEmailSendResult>(o.admin, 'hr.payslip.email.send', {
      runId: opened.runId,
      resendFailed: true,
    });
    expect(sendAfterAll.queuedCount).toBe(0);
    expect(sendAfterAll.skippedAlreadySentCount).toBe(3);

    // 4. Cross-tenant isolation, le_scope restriction, direct SQL write guards, and audit log PII redaction.
    await expect(o2.query(o2.owner, 'hr.payslip.email.list', { runId: opened.runId })).rejects.toMatchObject({
      status: 404,
    });

    const secondEntity = (
      await o.exec<{ id: string }>(o.owner, 'kernel.legal_entity.create', {
        name: 'Chi nhánh Miền Nam',
        kind: 'branch',
        taxCode: null,
        parentId: null,
      })
    ).id;
    const scopedMgr = await upsertIdentity(createDb(appPool), {
      issuer: 'hr10a',
      subject: `scoped-${o.tag}`,
      email: `scoped-${o.tag}@hr10a.test`,
      name: 'Quản Lý Chi Nhánh 2',
    });
    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')`,
      [o.orgId, scopedMgr],
    );
    await adminPool.query(
      `INSERT INTO ludy_kernel.role_assignment (org_id, user_id, role_key, legal_entity_id, granted_by)
       VALUES ($1, $2, 'external_accountant', $3, $4)`,
      [o.orgId, scopedMgr, secondEntity, o.owner],
    );
    const deliveryIdA = listSent.rows.find((r) => r.employeeId === empA)!.id!;
    const deliveryIdB = listSent.rows.find((r) => r.employeeId === empB)!.id!;
    const sqlClient = await appPool.connect();
    try {
      await sqlClient.query('BEGIN');
      await enterUser(sqlClient, scopedMgr, o.orgId);
      const scopedRows = await sqlClient.query(
        `SELECT id FROM ludy_hr.payslip_email_delivery WHERE org_id = $1`,
        [o.orgId],
      );
      expect(scopedRows.rows).toHaveLength(0);
      await sqlClient.query('ROLLBACK');

      await sqlClient.query('BEGIN');
      await enterUser(sqlClient, o.staffA, o.orgId);
      const otherStaffRows = await sqlClient.query(
        `SELECT id FROM ludy_hr.payslip_email_delivery WHERE org_id = $1 AND id = $2`,
        [o.orgId, deliveryIdB],
      );
      expect(otherStaffRows.rows).toHaveLength(0);
      const staffUpdate = await sqlClient.query(
        `UPDATE ludy_hr.payslip_email_delivery SET status = 'failed' WHERE org_id = $1 AND id = $2`,
        [o.orgId, deliveryIdA],
      );
      expect(staffUpdate.rowCount).toBe(0);
      await expect(
        sqlClient.query(
          `INSERT INTO ludy_hr.payslip_email_delivery (org_id, run_id, employee_id, status) VALUES ($1, $2, $3, 'queued')`,
          [o.orgId, opened.runId, empA],
        ),
      ).rejects.toMatchObject({ code: '42501' });
      await sqlClient.query('ROLLBACK');

      await sqlClient.query('BEGIN');
      await enterUser(sqlClient, o.owner, o.orgId);
      await expect(
        sqlClient.query(
          `UPDATE ludy_hr.payslip_email_delivery SET mail_message_id = $3 WHERE org_id = $1 AND id = $2`,
          [o.orgId, deliveryIdA, randomUUID()],
        ),
      ).rejects.toThrow();
      await sqlClient.query('ROLLBACK');

      await sqlClient.query('BEGIN');
      await enterUser(sqlClient, o.owner, o.orgId);
      await expect(
        sqlClient.query(`DELETE FROM ludy_hr.payslip_email_delivery WHERE org_id = $1 AND id = $2`, [
          o.orgId,
          deliveryIdA,
        ]),
      ).rejects.toMatchObject({ code: '42501' });
      await sqlClient.query('ROLLBACK');
    } finally {
      sqlClient.release();
    }

    const auditRows = await adminPool.query<{ detail: unknown }>(
      `SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command LIKE 'hr.payslip.email%'`,
      [o.orgId],
    );
    const auditBlob = JSON.stringify(auditRows.rows);
    expect(auditBlob).toContain(opened.runId);
    expect(auditBlob).not.toContain(o.staffAEmail);
    expect(auditBlob).not.toContain(o.staffBEmail);
    expect(auditBlob).not.toContain('Nguyễn Văn An');
    expect(auditBlob).not.toContain('15840000');

    // 5. Metered Ly `hr.payslip_delivery_summary`: P1..Pn pseudonymization, forbiddenNames, budget exhaustion, and AI-off fallback.
    const ports: HrPayslipDeliveryPorts = {
      read: ({ runId }) => o.query<HrPayslipDeliveryAiSource>(o.owner, 'hr.payslip.email.ai_source', { runId }),
      isAiStopped: async () => {
        const res = await o.query<{ aiStopped: boolean }>(o.owner, 'hr.self.ai_status', {});
        return res.aiStopped;
      },
      record: ({ runId, aiState }) =>
        o.exec<{ ok: true }>(o.owner, 'hr.payslip.email.ai_audit', { runId, aiState }),
    };

    const budget = new DraftBudget({ perUserPerMinute: 10, perOrgPerMinute: 30 });
    const seenPrompts: string[] = [];
    const seenForbidden: string[][] = [];
    const okMeter: AiMeter = {
      admit: async () => 'resv_ok',
      record: async () => {},
      release: async () => {},
    };
    const usedSummary = await summarizePayslipDelivery(
      hrPayslipDeliveryAi(
        {
          hrPayslipDeliverySummary: async (req, opts) => {
            seenPrompts.push(JSON.stringify(req));
            seenForbidden.push([...(opts?.forbidden ?? [])]);
            expect(opts?.forbidden).toContain('Nguyễn Văn An');
            expect(opts?.forbidden).toContain(o.staffAEmail);
            return {
              aiState: 'used',
              summary: 'Kỳ lương 2026-11 đã gửi thành công phần lớn nhân sự; còn 1 nhân sự chưa có email.',
              deterministicSummary: 'fallback',
              usage: null,
            };
          },
        },
        budget,
      ),
      ports,
      rt,
      o.orgId,
      asUser(o.owner),
      { runId: opened.runId, lang: 'vi', withAi: true },
      okMeter,
    );
    expect(usedSummary.aiState).toBe('used');
    expect(seenPrompts).toHaveLength(1);
    expect(seenPrompts[0]).toContain('"alias":"P1"');
    expect(seenPrompts[0]).not.toContain('Nguyễn Văn An');
    expect(seenPrompts[0]).not.toContain(o.staffAEmail);

    const offSummary: HrPayslipDeliverySummaryResult = await summarizePayslipDelivery(
      hrPayslipDeliveryAi(null, budget),
      ports,
      rt,
      o.orgId,
      asUser(o.owner),
      { runId: opened.runId, lang: 'vi', withAi: true },
      okMeter,
    );
    expect(offSummary.aiState).toBe('off');
    expect(offSummary.summary).toBe(offSummary.deterministicSummary);

    const leakSummary = await summarizePayslipDelivery(
      hrPayslipDeliveryAi(
        {
          hrPayslipDeliverySummary: async () => {
            throw new PayrollPromptLeakError();
          },
        },
        budget,
      ),
      ports,
      rt,
      o.orgId,
      asUser(o.owner),
      { runId: opened.runId, lang: 'vi', withAi: true },
      okMeter,
    );
    expect(leakSummary.aiState).toBe('failed');
    expect(leakSummary.summary).toBe(leakSummary.deterministicSummary);

    const exhaustedSummary = await summarizePayslipDelivery(
      hrPayslipDeliveryAi(
        {
          hrPayslipDeliverySummary: async () => {
            throw new AiBudgetExhaustedError('module', 'monthly');
          },
        },
        budget,
      ),
      ports,
      rt,
      o.orgId,
      asUser(o.owner),
      { runId: opened.runId, lang: 'vi', withAi: true },
      okMeter,
    );
    expect(exhaustedSummary.aiState).toBe('budget');
    expect(exhaustedSummary.summary).toBe(exhaustedSummary.deterministicSummary);

    // 6. PDPL erasure clears recipient_hint, provider_message_id, error_code cleanly.
    await o.exec(o.owner, 'hr.payroll.employee.end', { employeeId: empB, endedOn: '2026-11-30' });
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
      await adminPool.query<{
        recipient_hint: string | null;
        provider_message_id: string | null;
        error_code: string | null;
      }>(
        `SELECT recipient_hint, provider_message_id, error_code
           FROM ludy_hr.payslip_email_delivery
          WHERE org_id = $1 AND run_id = $2 AND employee_id = $3`,
        [o.orgId, opened.runId, empB],
      )
    ).rows[0]!;
    expect(erasedRow).toEqual({
      recipient_hint: null,
      provider_message_id: null,
      error_code: null,
    });

    // 7. org_purge deletes ludy_hr.payslip_email_delivery cleanly in FK-safe order.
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
    const purged = await purgeOrg(workerRt, 30, { ref: o.orgId, reason: 'Stage 10A cleanup' });
    expect(purged.kind).toBe('purged');

    const left = (
      await adminPool.query<{ c: string }>(
        `SELECT count(*)::text AS c FROM ludy_hr.payslip_email_delivery WHERE org_id = $1`,
        [o.orgId],
      )
    ).rows[0]?.c;
    expect(left).toBe('0');
  });
});
