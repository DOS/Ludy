// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 integration tests for HR Stage 47 S47-1 (#13210):
// - Training hours, completion status, skills proficiency, mandatory flag, and org-scoped file_id FK
// - Cross-org file_id isolation (app-level 404 HR_CERTIFICATE_FILE_NOT_FOUND + DB FK 23503)
// - Global non-VN categories & Global timezone parity on hr.certificates.skills_matrix
// - Skills matrix coverage %, mandatory gaps, single-point-of-failure detection, and 4 deterministic checks
// - Metered Ly compliance summary with AI off + PayrollPromptLeakError refusal
// - Content-free hr.certificates.renewal_reminders_sweep (org-local day idempotency, mute, zero PII, worker-only snapshot)
// - PDPL employee erasure clears skill_area = NULL & file_id = NULL + post-erasure immutability
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { sql } from 'kysely';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, readAccessibleOrgFile, upsertIdentity } from '@ludy/kernel';
import {
  HR_CERTIFICATE_RENEWAL_DUE_KIND,
  localDateInTimeZone,
  type HrCertificateListResult,
  type HrCertificateRenewalSweepResult,
  type HrCertificateWriteResult,
  type HrEmployeeErased,
  type HrSelfCertificateListResult,
  type HrSkillsMatrixResult,
  type HrWritten,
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
  type HrCertificateComplianceSource,
} from '@ludy/mod-hr';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import {
  hrCertificatesAi,
  summarizeEmployeeCertificates,
  type HrCertificatesPorts,
} from '../src/hr-certificates-ai.ts';
import { runHrCertificateRenewalSweep } from '../src/hr-notification-sweep.ts';
import { createSessionStatusSource } from '../src/sessions.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

function addDaysIso(baseIso: string, deltaDays: number): string {
  const [y, m, d] = baseIso.split('-').map(Number);
  const dt = new Date(Date.UTC(y!, m! - 1, d! + deltaDays));
  return dt.toISOString().slice(0, 10);
}

suite('HR Stage 47 S47-1 training, skills matrix, renewal reminders, and Global parity (#13210)', () => {
  const dbName = `ludy_test_hr47_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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
  const SYSTEM = { type: 'system' as const, component: 'hr-cert-renewal-test' };

  async function insertFile(orgId: string, filename: string): Promise<string> {
    const id = randomUUID();
    const sha = createHash('sha256').update(id).digest('hex');
    await adminPool.query(
      `INSERT INTO ludy_kernel.file (org_id, id, sha256, storage_key, generation, filename, content_type, size_bytes, source)
       VALUES ($1, $2, $3, $4, $5, $6, 'application/pdf', 2048, 'upload')`,
      [orgId, id, sha, `org/${orgId}/${sha}`, `content:${sha}`, filename],
    );
    return id;
  }

  async function setupOrg() {
    const tag = randomUUID().slice(0, 8);
    const db = createDb(appPool);
    const person = (role: string, name: string) =>
      upsertIdentity(db, {
        issuer: 'hr47',
        subject: `${role}-${tag}`,
        email: `${role}-${tag}@hr47.test`,
        name,
      });
    const owner = await person('owner', 'Org Owner');
    const admin = await person('admin', 'HR Manager');
    const staffA = await person('staffa', 'Alice Nguyen');
    const staffB = await person('staffb', 'Bob Tran');

    const { orgId } = await createOrg(rt, asUser(owner), `Org Stage 47 ${tag}`);
    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'member')`,
      [orgId, admin, staffA, staffB],
    );

    const exec = <O>(
      userId: string,
      name: string,
      input: unknown,
      actor: ReturnType<typeof asUser> | ReturnType<typeof asMfa> = asUser(userId),
    ) => rt.execute<O>(name, input, { actor, orgId });
    const query = <O>(userId: string, name: string, input: unknown = {}) =>
      rt.query<O>(name, input, { actor: asUser(userId), orgId });

    return { orgId, owner, admin, staffA, staffB, exec, query };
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

    rt = new Runtime(createDb(appPool), {
      manifests: TEST_MANIFESTS,
      sessions: createSessionStatusSource('off'),
      subjectVault,
      readAuditKey: randomBytes(32),
      stepUp: 'required' as const,
    }).register({
      commands: [...kernelCommands, ...hrCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...hrQueries],
    });

    workerRt = new Runtime(createDb(workerPool), {
      manifests: TEST_MANIFESTS,
      subjectVault,
    }).register({
      commands: [...kernelCommands, ...hrCommands],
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

  it('persists training, skills, mandatory flags, and org-scoped file_id; computes Global skills matrix & 4 checks; runs content-free renewal sweep; scrubs on PDPL erasure', async () => {
    const o = await setupOrg();

    const fileA = await insertFile(o.orgId, 'ehs-evidence.pdf');

    const empA = await o.exec<HrWritten>(
      o.owner,
      'hr.payroll.employee.add',
      {
        displayName: 'Alice Nguyen',
        jobTitle: 'Operations Lead',
        employment: {
          effectiveFrom: '2025-01-10',
          contractType: 'indefinite',
          region: 'I',
          baseWage: '18000000',
        },
      },
      asMfa(o.owner),
    );
    const empB = await o.exec<HrWritten>(
      o.owner,
      'hr.payroll.employee.add',
      {
        displayName: 'Bob Tran',
        jobTitle: 'Security Specialist',
        employment: {
          effectiveFrom: '2025-01-10',
          contractType: 'indefinite',
          region: 'I',
          baseWage: '20000000',
        },
      },
      asMfa(o.owner),
    );
    const empAId = empA.employeeId as string;
    const empBId = empB.employeeId as string;
    await o.exec(o.owner, 'hr.payroll.employee.link_member', { employeeId: empAId, userId: o.staffA }, asMfa(o.owner));
    await o.exec(o.owner, 'hr.payroll.employee.link_member', { employeeId: empBId, userId: o.staffB }, asMfa(o.owner));

    // Switch org to Global pack (US -> America/New_York) to verify Global timezone + non-VN categories.
    await adminPool.query(
      `UPDATE ludy_kernel.tenant SET localization_pack = 'global', country_code = 'US' WHERE org_id = $1`,
      [o.orgId],
    );
    const todayUs = localDateInTimeZone(new Date(), 'America/New_York');
    const yesterday = addDaysIso(todayUs, -1);
    const in10Days = addDaysIso(todayUs, 10);
    const in15Days = addDaysIso(todayUs, 15);
    const oneYearAgo = addDaysIso(todayUs, -365);

    // 1. Mandatory EHS cert on Alice WITH evidence file, expiring in 10d (valid holder, in 30d cluster).
    const ehsAlice = await o.exec<HrCertificateWriteResult>(o.admin, 'hr.certificates.create', {
      employeeId: empAId,
      category: 'ehs_safety',
      recordKind: 'certificate',
      proficiencyLevel: 'proficient',
      trainingHours: '6.5',
      completionStatus: 'completed',
      isMandatory: true,
      fileId: fileA,
      title: 'OSHA Workplace Safety',
      issuedOn: oneYearAgo,
      expiresOn: in10Days,
      renewalReminderDays: 30,
    });

    // 2. Mandatory Data Privacy training on Bob WITHOUT evidence file, EXPIRED yesterday.
    await o.exec<HrCertificateWriteResult>(o.admin, 'hr.certificates.create', {
      employeeId: empBId,
      category: 'data_privacy',
      recordKind: 'training',
      trainingHours: '2.25',
      completionStatus: 'completed',
      isMandatory: true,
      title: 'GDPR Annual Refresher',
      issuedOn: oneYearAgo,
      expiresOn: yesterday,
      renewalReminderDays: 30,
    });

    // 3. Skill record on Alice (only 1 holder -> SPOF) with skill_area and proficiency.
    const skillAlice = await o.exec<HrCertificateWriteResult>(o.admin, 'hr.certificates.create', {
      employeeId: empAId,
      category: 'professional_license',
      recordKind: 'skill',
      skillArea: 'SOC 2 Audit Lead',
      proficiencyLevel: 'expert',
      trainingHours: '12',
      completionStatus: 'completed',
      isMandatory: false,
      title: 'SOC 2 Lead Auditor',
      issuedOn: oneYearAgo,
      expiresOn: in15Days,
      renewalReminderDays: 30,
    });

    // Verify list returns new fields & orgTimezone.
    const listRes = await o.query<HrCertificateListResult>(o.admin, 'hr.certificates.list', {
      recordKind: 'skill',
    });
    expect(listRes.orgTimezone).toBe('America/New_York');
    expect(listRes.items).toHaveLength(1);
    expect(listRes.items[0]).toMatchObject({
      id: skillAlice.certificateId,
      recordKind: 'skill',
      skillArea: 'SOC 2 Audit Lead',
      proficiencyLevel: 'expert',
      trainingHours: '12.00',
      completionStatus: 'completed',
      isMandatory: false,
      fileId: null,
    });

    // Renew without explicit fileId clears fileId to null (does not reuse superseded evidence).
    const renewed = await o.exec<HrCertificateWriteResult>(o.admin, 'hr.certificates.renew', {
      certificateId: ehsAlice.certificateId,
      issuedOn: todayUs,
      expiresOn: addDaysIso(todayUs, 365),
    });
    expect(renewed.renewedFromId).toBe(ehsAlice.certificateId);
    const renewedRow = await o.query<HrCertificateListResult>(o.admin, 'hr.certificates.list', {
      employeeId: empAId,
      category: 'ehs_safety',
      status: 'valid',
    });
    expect(renewedRow.items[0]).toMatchObject({
      id: renewed.certificateId,
      isMandatory: true,
      fileId: null,
      trainingHours: '6.50',
    });

    // Explicitly attaching the new evidence file clears the missing-evidence warning.
    const fileARenewed = await insertFile(o.orgId, 'ehs-renewed-evidence.pdf');
    await o.exec(o.admin, 'hr.certificates.update', {
      certificateId: renewed.certificateId,
      fileId: fileARenewed,
    });

    // Put expiring-in-10d back on a second training record so 30d cluster check triggers >= 2.
    await o.exec<HrCertificateWriteResult>(o.admin, 'hr.certificates.create', {
      employeeId: empBId,
      category: 'anti_harassment',
      recordKind: 'training',
      trainingHours: '1.25',
      completionStatus: 'completed',
      isMandatory: false,
      title: 'Workplace Respect',
      issuedOn: oneYearAgo,
      expiresOn: in10Days,
      renewalReminderDays: 30,
    });

    // Verify self view includes new columns.
    const selfRes = await o.query<HrSelfCertificateListResult>(o.staffA, 'hr.self.certificates.list', {
      recordKind: 'certificate',
    });
    expect(selfRes.orgTimezone).toBe('America/New_York');
    expect(selfRes.items.some((i) => i.fileId === fileARenewed && i.isMandatory)).toBe(true);

    // missingEvidenceOnly filter matches compliance missingEvidenceCount (excludes optional non-certificate records).
    const missingEvidenceList = await o.query<HrCertificateListResult>(o.admin, 'hr.certificates.list', {
      status: 'valid',
      missingEvidenceOnly: true,
    });
    expect(missingEvidenceList.items).toHaveLength(1);
    expect(missingEvidenceList.items[0]?.title).toBe('GDPR Annual Refresher');

    // Distinct non-ASCII / punctuation skill names must NOT collide in the skills matrix.
    await o.exec<HrCertificateWriteResult>(o.admin, 'hr.certificates.create', {
      employeeId: empAId,
      category: 'other',
      recordKind: 'skill',
      skillArea: 'C++',
      proficiencyLevel: 'proficient',
      issuedOn: oneYearAgo,
      title: 'C++ Systems',
    });
    await o.exec<HrCertificateWriteResult>(o.admin, 'hr.certificates.create', {
      employeeId: empBId,
      category: 'other',
      recordKind: 'skill',
      skillArea: 'C#',
      proficiencyLevel: 'proficient',
      issuedOn: oneYearAgo,
      title: 'C# Backend',
    });

    // Skills Matrix: Global timezone, non-VN columns, coverage %, mandatory gaps, SPOF, training hours, 4 deterministic checks.
    const matrix = await o.query<HrSkillsMatrixResult>(o.admin, 'hr.certificates.skills_matrix', {
      language: 'en',
    });
    expect(matrix.localizationPack).toBe('global');
    expect(matrix.orgTimezone).toBe('America/New_York');
    expect(matrix.asOfDate).toBe(todayUs);
    expect(matrix.columns.some((c) => c.skillArea === 'C++')).toBe(true);
    expect(matrix.columns.some((c) => c.skillArea === 'C#')).toBe(true);
    expect(matrix.summary).toMatchObject({
      activeEmployees: 2,
      mandatoryColumns: 2,
      expiredMandatoryCount: 1,
      expiring30dCount: 2,
      missingEvidenceCount: 1, // Bob's mandatory GDPR training has no evidence file
      singlePointOfFailureCount: 4, // EHS, SOC 2 Audit Lead, C++, C#
      totalTrainingHours: '22.00', // 6.50 + 2.25 + 12.00 + 1.25
    });
    // Check codes exact match
    expect(matrix.deterministicChecks.map((c) => c.code)).toEqual([
      'cert_expired_mandatory',
      'cert_expiring_30d_cluster',
      'cert_missing_evidence_file',
      'skill_single_point_of_failure',
    ]);
    expect(matrix.deterministicChecks[0]?.severity).toBe('critical');
    expect(matrix.deterministicChecks[1]?.severity).toBe('warn');
    expect(matrix.deterministicChecks[2]?.severity).toBe('warn');
    expect(matrix.deterministicChecks[3]?.severity).toBe('warn');

    const aliceRow = matrix.employees.find((e) => e.employeeId === empAId)!;
    expect(aliceRow.totalTrainingHours).toBe('18.50');
    expect(aliceRow.mandatoryTotal).toBe(2);
    expect(aliceRow.mandatorySatisfied).toBe(1);
    expect(aliceRow.mandatoryGaps).toBe(1);
    expect(aliceRow.readinessPct).toBe('50.0');

    // AI-off compliance summary returns all 4 checks + orgTimezone + asOfDate.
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
    const offSummary = await summarizeEmployeeCertificates(
      hrCertificatesAi(null, new DraftBudget()),
      ports,
      rt,
      o.orgId,
      asUser(o.admin),
      { language: 'en' },
    );
    expect(offSummary.status).toBe('off');
    expect(offSummary.orgTimezone).toBe('America/New_York');
    expect(offSummary.asOfDate).toBe(todayUs);
    expect(offSummary.checks?.map((c) => c.code)).toEqual([
      'cert_expired_mandatory',
      'cert_expiring_30d_cluster',
      'cert_missing_evidence_file',
      'skill_single_point_of_failure',
    ]);
    expect(offSummary.counts.expiredMandatoryCount).toBe(1);

    // Mute hr.certificate_renewal_due for staffA to confirm mute preference is respected.
    await o.exec(o.staffA, 'kernel.notification.mute', {
      kind: HR_CERTIFICATE_RENEWAL_DUE_KIND,
      muted: true,
    });

    const sweep1 = await workerRt.execute<HrCertificateRenewalSweepResult>(
      'hr.certificates.renewal_reminders_sweep',
      { asOfDate: todayUs },
      { actor: SYSTEM, orgId: o.orgId },
    );
    expect(sweep1.orgTimezone).toBe('America/New_York');
    expect(sweep1.dueCertificates).toBe(3); // Bob GDPR expired + Alice SOC2 in 15d + Bob Respect in 10d
    // Candidates: owner, admin (manager key) + staffA (self key, muted) + staffB (self key)
    expect(sweep1.candidates).toBe(4);
    expect(sweep1.notified).toBe(3);
    expect(sweep1.deduplicated).toBe(1);

    const { rows: notifRows } = await adminPool.query<{
      user_id: string;
      dedupe_key: string;
      subject_type: string | null;
      detail: Record<string, unknown>;
    }>(
      `SELECT user_id, dedupe_key, subject_type, detail
         FROM ludy_kernel.notification
        WHERE org_id = $1 AND kind = $2`,
      [o.orgId, HR_CERTIFICATE_RENEWAL_DUE_KIND],
    );
    expect(notifRows).toHaveLength(3);
    for (const row of notifRows) {
      expect(row.subject_type).toBeNull();
      expect(row.detail).toEqual({});
    }
    expect(notifRows.some((r) => r.user_id === o.staffA)).toBe(false);

    // Repeat run on the same org-local day produces 0 new notifications.
    const sweep2 = await workerRt.execute<HrCertificateRenewalSweepResult>(
      'hr.certificates.renewal_reminders_sweep',
      { asOfDate: todayUs },
      { actor: SYSTEM, orgId: o.orgId },
    );
    expect(sweep2.notified).toBe(0);
    expect(sweep2.deduplicated).toBe(4);

    // runHrCertificateRenewalSweep must discover and notify owners/admins even when NO employees are linked to logins.
    const unlinkedOrg = await setupOrg();
    const unlinkedEmp = await unlinkedOrg.exec<HrWritten>(
      unlinkedOrg.owner,
      'hr.payroll.employee.add',
      {
        displayName: 'Unlinked Employee',
        jobTitle: 'Field Tech',
        employment: {
          effectiveFrom: '2025-01-10',
          contractType: 'indefinite',
          region: 'I',
          baseWage: '15000000',
        },
      },
      asMfa(unlinkedOrg.owner),
    );
    await unlinkedOrg.exec(unlinkedOrg.admin, 'hr.certificates.create', {
      employeeId: unlinkedEmp.employeeId as string,
      category: 'safety_atld',
      recordKind: 'certificate',
      completionStatus: 'completed',
      isMandatory: true,
      title: 'Unlinked overdue cert',
      issuedOn: oneYearAgo,
      expiresOn: yesterday,
      renewalReminderDays: 30,
    });
    const sweepTotals = await runHrCertificateRenewalSweep({
      runtime: workerRt,
      workerDb: createDb(workerPool),
    });
    expect(sweepTotals.orgs).toBeGreaterThanOrEqual(1);
    const { rows: unlinkedNotifs } = await adminPool.query<{ user_id: string }>(
      `SELECT user_id FROM ludy_kernel.notification WHERE org_id = $1 AND kind = $2`,
      [unlinkedOrg.orgId, HR_CERTIFICATE_RENEWAL_DUE_KIND],
    );
    expect(unlinkedNotifs.map((r) => r.user_id).sort()).toEqual(
      [unlinkedOrg.admin, unlinkedOrg.owner].sort(),
    );

    // PDPL erasure clears skill_area & file_id; post-erasure update guard rejects rewriting either.
    await o.exec(o.owner, 'hr.payroll.employee.end', { employeeId: empAId, endedOn: todayUs });
    await adminPool.query(
      `UPDATE ludy_hr.payroll_employee SET ended_on = '2010-01-01' WHERE org_id = $1 AND id = $2`,
      [o.orgId, empAId],
    );
    const erased = await o.exec<HrEmployeeErased>(
      o.owner,
      'hr.payroll.employee.erase',
      { employeeId: empAId },
      asMfa(o.owner),
    );
    expect(erased.cleared).toContain('employee certificate details and notes');

    const { rows: afterErase } = await adminPool.query<{
      title: string;
      skill_area: string | null;
      file_id: string | null;
    }>(
      `SELECT title, skill_area, file_id
         FROM ludy_hr.employee_certificate
        WHERE org_id = $1 AND employee_id = $2`,
      [o.orgId, empAId],
    );
    expect(afterErase.length).toBeGreaterThanOrEqual(2);
    expect(afterErase.every((r) => r.title === '[erased]' && r.skill_area === null && r.file_id === null)).toBe(true);

    await expect(
      adminPool.query(
        `UPDATE ludy_hr.employee_certificate SET skill_area = 'Restored' WHERE org_id = $1 AND employee_id = $2`,
        [o.orgId, empAId],
      ),
    ).rejects.toThrow(/HR_CERTIFICATE_ERASE_IMMUTABLE/);
    await expect(
      adminPool.query(
        `UPDATE ludy_hr.employee_certificate SET file_id = $3 WHERE org_id = $1 AND employee_id = $2`,
        [o.orgId, empAId, fileA],
      ),
    ).rejects.toThrow(/HR_CERTIFICATE_ERASE_IMMUTABLE/);
  });

  it('enforces dedicated hr_evidence source isolation, RBAC, and HR/self-scoped read ACL (#13235)', async () => {
    const o = await setupOrg();
    const otherOrg = await setupOrg();
    const db = createDb(appPool);
    const viewer = await upsertIdentity(db, {
      issuer: 'hr47',
      subject: `viewer-${randomUUID().slice(0, 8)}`,
      email: `viewer-${randomUUID().slice(0, 8)}@hr47.test`,
      name: 'Read Only Viewer',
    });
    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'viewer')`,
      [o.orgId, viewer],
    );

    const empA = await o.exec<HrWritten>(
      o.owner,
      'hr.payroll.employee.add',
      {
        displayName: 'Alice Evidence',
        jobTitle: 'Safety Specialist',
        employment: {
          effectiveFrom: '2025-01-10',
          contractType: 'indefinite',
          region: 'I',
          baseWage: '15000000',
        },
      },
      asMfa(o.owner),
    );
    const empAId = empA.employeeId as string;
    await o.exec(o.owner, 'hr.payroll.employee.link_member', { employeeId: empAId, userId: o.staffA }, asMfa(o.owner));

    const { rows: [branchB] } = await adminPool.query<{ id: string }>(
      `INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by)
       VALUES ($1, 'Branch B HR', 'branch', $2)
       RETURNING id`,
      [o.orgId, o.owner],
    );

    const shaOf = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
    const ingest = (
      orgId: string,
      userId: string,
      bytes: Uint8Array,
      source: 'hr_evidence' | 'agreement' | 'upload' | 'social' | 'import' | 'expense_receipt' | 'email',
      runtimeRef: Runtime = rt,
    ) => {
      const sha256 = shaOf(bytes);
      return runtimeRef.execute<{ fileId: string; duplicate: boolean }>(
        'kernel.file.ingest',
        {
          filename: `evidence-${sha256.slice(0, 6)}.pdf`,
          contentType: 'application/pdf',
          sizeBytes: bytes.byteLength,
          sha256,
          storageKey: `org/${orgId}/${sha256}`,
          generation: `content:${sha256}`,
          source,
        },
        { actor: source === 'email' ? SYSTEM : asUser(userId), orgId },
      );
    };

    // 1. Upload begin & ingest RBAC: owner/admin allowed; member/viewer refused 403.
    await expect(
      o.exec(o.admin, 'kernel.file.upload.begin', { purpose: 'hr_evidence' }),
    ).resolves.toMatchObject({ maxBytes: expect.any(Number) });
    await expect(
      o.exec(o.owner, 'kernel.file.upload.begin', { purpose: 'hr_evidence' }),
    ).resolves.toMatchObject({ maxBytes: expect.any(Number) });
    await expect(
      o.exec(o.staffA, 'kernel.file.upload.begin', { purpose: 'hr_evidence' }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    await expect(
      o.exec(viewer, 'kernel.file.upload.begin', { purpose: 'hr_evidence' }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    const memberBytes = new TextEncoder().encode(`%PDF-1.4 member-hr-${randomUUID()}`);
    await expect(ingest(o.orgId, o.staffA, memberBytes, 'hr_evidence')).rejects.toMatchObject({
      code: 'FORBIDDEN',
      status: 403,
    });
    await expect(ingest(o.orgId, viewer, memberBytes, 'hr_evidence')).rejects.toMatchObject({
      code: 'FORBIDDEN',
      status: 403,
    });

    // 2. Dedicated hr_evidence ingest stores without emitting kernel.file.ingested and deduplicates quietly.
    const hrBytes = new TextEncoder().encode(`%PDF-1.4 hr-evidence-${randomUUID()}`);
    const hrStored = await ingest(o.orgId, o.admin, hrBytes, 'hr_evidence');
    expect(hrStored.duplicate).toBe(false);
    const { rows: [ingestedEvents] } = await adminPool.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM ludy_kernel.outbox_event
        WHERE org_id = $1 AND type = 'kernel.file.ingested' AND payload->>'fileId' = $2`,
      [o.orgId, hrStored.fileId],
    );
    expect(Number(ingestedEvents?.n ?? 0)).toBe(0);
    const hrDup = await ingest(o.orgId, o.admin, hrBytes, 'hr_evidence');
    expect(hrDup).toEqual({ fileId: hrStored.fileId, duplicate: true });

    // 3. Source isolation: collisions with agreement/upload/expense_receipt fail FILE_SOURCE_CONFLICT; social fails FILE_IS_DOCUMENT; import fails FILE_IS_NOT_IMPORT; inbound email stays duplicate.
    const expectedConflicts: ReadonlyArray<readonly ['agreement' | 'upload' | 'social' | 'import' | 'expense_receipt', string]> = [
      ['agreement', 'FILE_SOURCE_CONFLICT'],
      ['upload', 'FILE_SOURCE_CONFLICT'],
      ['social', 'FILE_IS_DOCUMENT'],
      ['import', 'FILE_IS_NOT_IMPORT'],
      ['expense_receipt', 'FILE_SOURCE_CONFLICT'],
    ];
    for (const [other, code] of expectedConflicts) {
      await expect(ingest(o.orgId, o.owner, hrBytes, other)).rejects.toMatchObject({
        code,
        status: 409,
      });
    }
    const emailDup = await ingest(o.orgId, o.owner, hrBytes, 'email', workerRt);
    expect(emailDup).toEqual({ fileId: hrStored.fileId, duplicate: true });

    const agreementBytes = new TextEncoder().encode(`%PDF-1.4 agreement-${randomUUID()}`);
    const agreementStored = await ingest(o.orgId, o.owner, agreementBytes, 'agreement');
    await expect(ingest(o.orgId, o.owner, agreementBytes, 'hr_evidence')).rejects.toMatchObject({
      code: 'FILE_SOURCE_CONFLICT',
      status: 409,
    });
    // Attaching an 'agreement' file to an HR certificate is refused with 409 FILE_SOURCE_CONFLICT.
    const today = localDateInTimeZone(new Date(), 'UTC');
    await expect(
      o.exec(o.admin, 'hr.certificates.create', {
        employeeId: empAId,
        category: 'ehs_safety',
        title: 'Wrong agreement source',
        issuedOn: today,
        fileId: agreementStored.fileId,
      }),
    ).rejects.toMatchObject({ code: 'FILE_SOURCE_CONFLICT', status: 409 });

    // 4. Unattached hr_evidence ACL: whole-org owner/admin may preview and re-upload/attach deduplicated files;
    //    members, viewer, and foreign org get 404.
    const unattachedBytes = new TextEncoder().encode(`%PDF-1.4 hr-unattached-${randomUUID()}`);
    const unattachedStored = await ingest(o.orgId, o.admin, unattachedBytes, 'hr_evidence');
    const ownerReupload = await ingest(o.orgId, o.owner, unattachedBytes, 'hr_evidence');
    expect(ownerReupload).toEqual({ fileId: unattachedStored.fileId, duplicate: true });
    for (const allowedHr of [o.admin, o.owner]) {
      await expect(o.query(allowedHr, 'kernel.file.get', { id: unattachedStored.fileId })).resolves.toMatchObject({
        id: unattachedStored.fileId,
        source: 'hr_evidence',
      });
    }
    for (const deniedUser of [o.staffA, o.staffB, viewer]) {
      await expect(o.query(deniedUser, 'kernel.file.get', { id: unattachedStored.fileId })).rejects.toMatchObject({
        code: 'NOT_FOUND',
        status: 404,
      });
    }
    await expect(otherOrg.query(otherOrg.owner, 'kernel.file.get', { id: unattachedStored.fileId })).rejects.toMatchObject({
      code: 'NOT_FOUND',
      status: 404,
    });
    // Owner can attach the deduplicated file that admin originally uploaded and cancelled.
    await expect(
      o.exec<HrCertificateWriteResult>(o.owner, 'hr.certificates.create', {
        employeeId: empAId,
        category: 'data_privacy',
        recordKind: 'training',
        isMandatory: false,
        fileId: ownerReupload.fileId,
        title: 'Owner Attached Deduplicated Evidence',
        issuedOn: today,
      }),
    ).resolves.toMatchObject({ certificateId: expect.any(String) });

    // 5. Attach to Alice's certificate: owner, admin, and linked staffA can read; staffB, viewer, foreign org, and narrowed le_scope get 404.
    await o.exec<HrCertificateWriteResult>(o.admin, 'hr.certificates.create', {
      employeeId: empAId,
      category: 'ehs_safety',
      recordKind: 'certificate',
      isMandatory: true,
      fileId: hrStored.fileId,
      title: 'HR Evidence ACL Check',
      issuedOn: today,
    });
    for (const allowedUser of [o.admin, o.owner, o.staffA]) {
      await expect(o.query(allowedUser, 'kernel.file.get', { id: hrStored.fileId })).resolves.toMatchObject({
        id: hrStored.fileId,
        source: 'hr_evidence',
      });
    }
    for (const deniedUser of [o.staffB, viewer]) {
      await expect(o.query(deniedUser, 'kernel.file.get', { id: hrStored.fileId })).rejects.toMatchObject({
        code: 'NOT_FOUND',
        status: 404,
      });
    }
    await expect(otherOrg.query(otherOrg.owner, 'kernel.file.get', { id: hrStored.fileId })).rejects.toMatchObject({
      code: 'NOT_FOUND',
      status: 404,
    });

    // Narrowed le_scope excluding Alice's legal entity denies readAccessibleOrgFile with 404
    // for BOTH owner and the uploading admin (no unattached-preview fallthrough bypass).
    const adminDb = createDb(adminPool);
    for (const scopedUser of [o.owner, o.admin]) {
      await expect(
        adminDb.transaction().execute(async (trx) => {
          await sql`SELECT ludy_kernel.ctx_write(jsonb_build_object(
            'v', 1, 'org', ${o.orgId}::uuid, 'actor', 'user', 'user', ${scopedUser}::uuid,
            'role', 'admin', 'le_scope', jsonb_build_array(${branchB!.id}::text), 'flags', '[]'::jsonb
          ))`.execute(trx);
          await sql`SET LOCAL ROLE ludy_tenant`.execute(trx);
          return readAccessibleOrgFile({ trx, orgId: o.orgId }, hrStored.fileId);
        }),
      ).rejects.toMatchObject({ code: 'NOT_FOUND', status: 404 });
    }

    // 6. After PDPL erasure clears employee_certificate.file_id, linked staffA loses read access immediately (404).
    await o.exec(o.owner, 'hr.payroll.employee.end', { employeeId: empAId, endedOn: today });
    await adminPool.query(
      `UPDATE ludy_hr.payroll_employee SET ended_on = '2010-01-01' WHERE org_id = $1 AND id = $2`,
      [o.orgId, empAId],
    );
    await o.exec<HrEmployeeErased>(
      o.owner,
      'hr.payroll.employee.erase',
      { employeeId: empAId },
      asMfa(o.owner),
    );
    await expect(o.query(o.staffA, 'kernel.file.get', { id: hrStored.fileId })).rejects.toMatchObject({
      code: 'NOT_FOUND',
      status: 404,
    });
  });
});
