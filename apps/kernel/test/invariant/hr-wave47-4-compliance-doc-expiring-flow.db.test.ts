// SPDX-License-Identifier: AGPL-3.0-only
// Wave 47-4 (#14274): Self-contained PostgreSQL 17 security invariant suite for hr.compliance_doc.expiring_soon:
// - Worker-only SECURITY DEFINER ludy_hr.flow_compliance_doc_expiring_snapshot denies ludy_app,
//   ludy_tenant, ludy_definer_tenant, and PUBLIC; grants EXECUTE strictly to ludy_worker;
//   denies non-system context (42501)
// - hr.flow.compliance_doc_expiring rejects non-system callers (403 FORBIDDEN)
// - Read-only query hr.flow.compliance_doc_expiring_eval writes zero nested R0 audit_event rows (#14104)
// - Mirrors expiry semantics of computeCertificateExpiryState / certificateComplianceSource and
//   computeDocumentExpiryState / buildMandatoryChecklistForEmployee: excludes erased/inactive employees,
//   erased documents, future-issued certificates (issued_on > as_of_date), and expired/expiring mandatory
//   document rows superseded by a valid replacement beyond the horizon
// - Uses org timezone (resolveOrgTimezone + localDateInTimeZone) consistently for eval, sweep, hydrate, dryRun
// - Uses opaque key-only state_digest for sweep dedup (prevents count-collision suppression, <= 160 chars,
//   never exposed in rawPayload/UI/prompts) and rejects stale queued counts at dispatch
// - Enforces strict org_id / legal_entity_id / active-tenant / hr-app-on isolation and horizon guards
// - Emits strictly non-PII per-legal_entity_id aggregate counts and urgency bucket
//   (zero employee names, zero UUIDs, zero CCCDs, zero certificate numbers, zero file names/IDs)
// - Installs compliance_doc_expiring_review (hasAiStep=false, descriptions <= 500 chars, static content-free
//   R1 task + link-only notice, no public channel auto-binding, zero auto-revoke/termination mutations)
// - Blocks custom AI steps with CONFIDENTIAL_AI_BLOCKED (zero LLM calls) and blocks task interpolation
//   of confidential trigger fields with PRIVATE_SOURCE_VISIBILITY_LEAK
// Part of the invariant suite (docs/security/invariant-suite.md): imports only code under test and ./fixtures/.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import {
  createOrg,
  kernelCommands,
  kernelQueries,
  upsertIdentity,
  type FlowDispatchResult,
  type FlowScheduleCandidatesResult,
} from '@ludy/kernel';
import {
  localDateInTimeZone,
  resolveOrgTimezone,
  type FlowDryRunResult,
  type FlowTemplateView,
  type FlowView,
  type HrFlowComplianceDocExpiring,
} from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import {
  classifyComplianceCertificateExpiry,
  classifyComplianceDocumentExpiry,
  complianceDocExpiryBucketOf,
  hrCommands,
  hrQueries,
} from '@ludy/mod-hr';
import { systemMeter } from '../../src/ai-meter.ts';
import { runAutomationFlowAiJob } from '../../src/automation-flows-ai-worker.ts';
import { runAutomationFlowJob } from '../../src/automation-flows-worker.ts';
import {
  createDbPool,
  createRawPool,
  resolveDbIdentifiers,
  setActiveRolePasswords,
  type DbIdentifiers,
} from './fixtures/db-identifiers.ts';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const SYSTEM_ACTOR = { type: 'system' as const, component: 'kernel.flows' };
const FORBIDDEN_KEYS = new Set([
  'employeeId',
  'employee_id',
  'displayName',
  'display_name',
  'name',
  'cccd',
  'nationalId',
  'certificateNo',
  'certificate_no',
  'fileId',
  'file_id',
  'fileName',
  'file_name',
  'title',
  'issuer',
  'note',
  'notes',
  'email',
  'phone',
]);

function addDaysIso(isoDate: string, days: number): string {
  const [y, m, d] = isoDate.split('-').map(Number);
  return new Date(Date.UTC(y!, m! - 1, d! + days)).toISOString().slice(0, 10);
}

suite('invariant: Wave 47-4 hr.compliance_doc.expiring_soon snapshot & PDPL isolation (#14274)', () => {
  const dbName = `ludy_inv_hr_compdoc_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminPool: pg.Pool;
  let appPool: pg.Pool;
  let workerPool: pg.Pool;
  let appRt: Runtime;
  let workerRt: Runtime;
  let ids: DbIdentifiers;
  let orgA = '';
  let orgB = '';
  let orgUs = '';
  let entityA1 = '';
  let entityA2 = '';
  let entityA3 = '';
  let entityB1 = '';
  let entityUs1 = '';
  let owner = '';
  let empA1Full = '';
  let empA1Docs = '';
  let empA1Erased = '';
  let empA1Ended = '';
  let empA2 = '';
  let empA3 = '';
  let empB1 = '';
  let erasedDocId = '';
  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });

  beforeAll(async () => {
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.end();

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    const adminUrl = base.toString();

    await migrate({ adminUrl, dir: MIGRATIONS });
    ids = await resolveDbIdentifiers(adminUrl);
    await setActiveRolePasswords(
      adminUrl,
      { ludy_app: 'inv-app-pw', ludy_worker: 'inv-worker-pw' },
      ids,
    );

    const appUrl = new URL(adminUrl);
    appUrl.username = ids.roleName('ludy_app');
    appUrl.password = 'inv-app-pw';

    const workerUrl = new URL(adminUrl);
    workerUrl.username = ids.roleName('ludy_worker');
    workerUrl.password = 'inv-worker-pw';

    adminPool = createRawPool({ connectionString: adminUrl, max: 4 });
    appPool = createDbPool({ connectionString: appUrl.toString(), max: 4 });
    workerPool = createDbPool({ connectionString: workerUrl.toString(), max: 4 });
    const appDb = createDb(appPool);
    const workerDb = createDb(workerPool);
    const commands = [...kernelCommands, ...hrCommands];
    const queries = [...kernelQueries({ inboundDomain: null }), ...hrQueries];
    appRt = new Runtime(appDb, { manifests: TEST_MANIFESTS }).register({ commands, queries });
    workerRt = new Runtime(workerDb, { manifests: TEST_MANIFESTS }).register({ commands, queries });

    owner = await upsertIdentity(appDb, {
      issuer: 'inv-hr-compdoc-14274',
      subject: randomUUID(),
      email: 'owner@inv-hr-compdoc-14274.test',
      name: 'Owner',
    });
    ({ orgId: orgA } = await createOrg(appRt, asUser(owner), 'Inv Compliance Doc Org A'));
    ({ orgId: orgB } = await createOrg(appRt, asUser(owner), 'Inv Compliance Doc Org B'));
    ({ orgId: orgUs } = await createOrg(appRt, asUser(owner), 'Inv Compliance Doc Org US'));
    await adminPool.query(
      `UPDATE ludy_kernel.tenant SET localization_pack = 'global', country_code = 'US' WHERE org_id = $1`,
      [orgUs],
    );

    const entA1 = await adminPool.query<{ id: string }>(
      `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default LIMIT 1`,
      [orgA],
    );
    entityA1 = entA1.rows[0]!.id;
    entityA2 = randomUUID();
    entityA3 = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_kernel.legal_entity (org_id, id, name, kind, is_default, created_by)
       VALUES
         ($1, $2, 'Secret Branch Entity A2', 'branch', false, $4),
         ($1, $3, 'Secret Branch Entity A3', 'branch', false, $4)`,
      [orgA, entityA2, entityA3, owner],
    );
    const entB1 = await adminPool.query<{ id: string }>(
      `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default LIMIT 1`,
      [orgB],
    );
    entityB1 = entB1.rows[0]!.id;
    const entUs1 = await adminPool.query<{ id: string }>(
      `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default LIMIT 1`,
      [orgUs],
    );
    entityUs1 = entUs1.rows[0]!.id;

    const seedEmployee = async (
      orgId: string,
      leId: string,
      displayName: string,
      status: 'active' | 'ended' = 'active',
    ) => {
      const id = randomUUID();
      await adminPool.query(
        `INSERT INTO ludy_hr.payroll_employee (
           org_id, id, legal_entity_id, display_name, status, ended_on, created_by
         )
         VALUES (
           $1, $2, $3, $4, $5,
           CASE WHEN $5 = 'ended' THEN '2026-12-31'::date ELSE NULL END,
           $6
         )`,
        [orgId, id, leId, displayName, status, owner],
      );
      return id;
    };

    const seedCert = async (args: {
      orgId: string;
      leId: string;
      employeeId: string;
      title: string;
      certificateNo?: string;
      issuedOn: string;
      expiresOn: string | null;
      status?: 'valid' | 'renewed' | 'revoked';
      completionStatus?: 'enrolled' | 'in_progress' | 'completed';
    }) => {
      const id = randomUUID();
      const status = args.status ?? 'valid';
      await adminPool.query(
        `INSERT INTO ludy_hr.employee_certificate (
           org_id, id, legal_entity_id, employee_id, category, record_kind,
           completion_status, is_mandatory, title, certificate_no,
           issued_on, expires_on, renewal_reminder_days, status,
           revoked_at, revoked_by, created_by
         )
         VALUES (
           $1, $2, $3, $4, 'safety_atld', 'certificate',
           $5, true, $6, $7,
           $8::date, $9::date, 30, $10,
           CASE WHEN $10 = 'revoked' THEN pg_catalog.now() ELSE NULL END,
           CASE WHEN $10 = 'revoked' THEN $11::uuid ELSE NULL END,
           $11::uuid
         )`,
        [
          args.orgId,
          id,
          args.leId,
          args.employeeId,
          args.completionStatus ?? 'completed',
          args.title,
          args.certificateNo ?? null,
          args.issuedOn,
          args.expiresOn,
          status,
          owner,
        ],
      );
      return id;
    };

    const seedDoc = async (args: {
      orgId: string;
      leId: string;
      employeeId: string;
      kind: 'cccd_id' | 'degree_certificate' | 'health_check' | 'tax_commitment_08' | 'prior_decision' | 'other';
      title: string;
      issuedOn?: string | null;
      expiresOn?: string | null;
      status?: 'valid' | 'pending_review' | 'expired' | 'revoked';
    }) => {
      const id = randomUUID();
      await adminPool.query(
        `INSERT INTO ludy_hr.employee_document (
           org_id, id, legal_entity_id, employee_id, uploaded_by,
           document_kind, title, issued_on, expires_on, status
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8::date, $9::date, $10)`,
        [
          args.orgId,
          id,
          args.leId,
          args.employeeId,
          owner,
          args.kind,
          args.title,
          args.issuedOn ?? null,
          args.expiresOn ?? null,
          args.status ?? 'valid',
        ],
      );
      return id;
    };

    // Entity A1 evaluation anchor: 2027-03-01, horizon 30d -> window [2027-03-01..2027-03-31].
    // empA1Full: all 4 mandatory docs present & valid (health_check expiring 2027-03-11 -> expiringDocCount +1).
    // Includes a superseded expired tax_commitment_08 row alongside a valid replacement expiring 2027-06-01 (EXCLUDED).
    // Certs: 1 expired (2027-02-24 -> expiredCertCount +1), 1 expiring (2027-03-11 -> expiringCertCount +1),
    // plus ignored future-issued (issued_on 2027-03-10), in_progress, renewed, and revoked certs.
    empA1Full = await seedEmployee(orgA, entityA1, 'Secret Nguyen Full Docs');
    await seedDoc({ orgId: orgA, leId: entityA1, employeeId: empA1Full, kind: 'cccd_id', title: 'Secret CCCD 079090001111' });
    await seedDoc({ orgId: orgA, leId: entityA1, employeeId: empA1Full, kind: 'degree_certificate', title: 'Secret Degree Scan' });
    await seedDoc({
      orgId: orgA,
      leId: entityA1,
      employeeId: empA1Full,
      kind: 'health_check',
      title: 'Secret Health Check PDF',
      issuedOn: '2026-03-11',
      expiresOn: '2027-03-11',
      status: 'valid',
    });
    await seedDoc({
      orgId: orgA,
      leId: entityA1,
      employeeId: empA1Full,
      kind: 'tax_commitment_08',
      title: 'Secret Superseded Old Tax 08',
      issuedOn: '2025-01-01',
      expiresOn: '2026-01-01',
      status: 'expired',
    });
    await seedDoc({
      orgId: orgA,
      leId: entityA1,
      employeeId: empA1Full,
      kind: 'tax_commitment_08',
      title: 'Secret Tax 08 Commitment',
      issuedOn: '2026-06-01',
      expiresOn: '2027-06-01',
      status: 'valid',
    });
    await seedCert({
      orgId: orgA,
      leId: entityA1,
      employeeId: empA1Full,
      title: 'Secret ATLD Expired Cert',
      certificateNo: 'ATLD-EXP-001',
      issuedOn: '2025-02-24',
      expiresOn: '2027-02-24',
      status: 'valid',
      completionStatus: 'completed',
    });
    await seedCert({
      orgId: orgA,
      leId: entityA1,
      employeeId: empA1Full,
      title: 'Secret PCCC Expiring Cert',
      certificateNo: 'PCCC-SOON-002',
      issuedOn: '2026-03-11',
      expiresOn: '2027-03-11',
      status: 'valid',
      completionStatus: 'completed',
    });
    await seedCert({
      orgId: orgA,
      leId: entityA1,
      employeeId: empA1Full,
      title: 'Secret Future Issued Cert',
      issuedOn: '2027-03-10',
      expiresOn: '2027-03-25',
      status: 'valid',
      completionStatus: 'completed',
    });
    await seedCert({
      orgId: orgA,
      leId: entityA1,
      employeeId: empA1Full,
      title: 'Secret InProgress Cert',
      issuedOn: '2026-03-05',
      expiresOn: '2027-03-05',
      status: 'valid',
      completionStatus: 'in_progress',
    });
    await seedCert({
      orgId: orgA,
      leId: entityA1,
      employeeId: empA1Full,
      title: 'Secret Renewed Cert',
      issuedOn: '2024-01-01',
      expiresOn: '2025-01-01',
      status: 'renewed',
      completionStatus: 'completed',
    });
    await seedCert({
      orgId: orgA,
      leId: entityA1,
      employeeId: empA1Full,
      title: 'Secret Revoked Cert',
      issuedOn: '2024-01-01',
      expiresOn: '2025-01-01',
      status: 'revoked',
      completionStatus: 'completed',
    });

    // empA1Docs:
    // - cccd_id pending_review (NOT expired, NOT expiring, NOT missing)
    // - degree_certificate status='expired' with NULL expires_on (expiredDocCount +1, NOT missing)
    // - health_check status='revoked' (NOT expired/expiring, IS missingMandatoryDocCount +1)
    // - tax_commitment_08 omitted (IS missingMandatoryDocCount +1)
    empA1Docs = await seedEmployee(orgA, entityA1, 'Secret Tran Pending Docs');
    await seedDoc({
      orgId: orgA,
      leId: entityA1,
      employeeId: empA1Docs,
      kind: 'cccd_id',
      title: 'Secret Pending CCCD 079090002222',
      status: 'pending_review',
    });
    await seedDoc({
      orgId: orgA,
      leId: entityA1,
      employeeId: empA1Docs,
      kind: 'degree_certificate',
      title: 'Secret Expired Degree',
      expiresOn: null,
      status: 'expired',
    });
    await seedDoc({
      orgId: orgA,
      leId: entityA1,
      employeeId: empA1Docs,
      kind: 'health_check',
      title: 'Secret Revoked Health Check',
      expiresOn: '2026-01-01',
      status: 'revoked',
    });

    // empA1Erased: seeded active with expired cert + doc, then erased (satisfies 10-year retention guard
    // and HR_DOCUMENT_ERASE_REQUIRES_EMPLOYEE_ERASE / HR_DOCUMENT_ERASE_IMMUTABLE triggers) -> EXCLUDED.
    // d.erased_at IS NULL remains defense-in-depth in the snapshot query alongside INNER JOIN active_employees.
    empA1Erased = await seedEmployee(orgA, entityA1, 'Secret Erased Staff', 'active');
    await seedCert({
      orgId: orgA,
      leId: entityA1,
      employeeId: empA1Erased,
      title: 'Secret Erased Employee Cert',
      issuedOn: '2024-01-01',
      expiresOn: '2025-01-01',
      status: 'valid',
    });
    erasedDocId = await seedDoc({
      orgId: orgA,
      leId: entityA1,
      employeeId: empA1Erased,
      kind: 'prior_decision',
      title: 'Secret Erased Decision',
      issuedOn: '2025-01-01',
      expiresOn: '2026-01-01',
      status: 'valid',
    });
    await adminPool.query(
      `UPDATE ludy_hr.payroll_employee
          SET status = 'ended', ended_on = '2015-12-31'::date, erased_at = pg_catalog.now(), display_name = '[erased]'
        WHERE org_id = $1 AND id = $2`,
      [orgA, empA1Erased],
    );
    await adminPool.query(
      `UPDATE ludy_hr.employee_document
          SET erased_at = pg_catalog.now(), status = 'revoked', title = '[Đã xóa PDPL]', file_id = NULL, issuer = NULL, notes = NULL
        WHERE org_id = $1 AND id = $2`,
      [orgA, erasedDocId],
    );

    // empA1Ended: inactive employee with expired cert + missing docs -> EXCLUDED.
    empA1Ended = await seedEmployee(orgA, entityA1, 'Secret Ended Staff', 'ended');
    await seedCert({
      orgId: orgA,
      leId: entityA1,
      employeeId: empA1Ended,
      title: 'Secret Ended Employee Cert',
      issuedOn: '2024-01-01',
      expiresOn: '2025-01-01',
      status: 'valid',
    });

    // Entity A2: expiring_soon bucket only (no expired items, no missing mandatory docs).
    empA2 = await seedEmployee(orgA, entityA2, 'Secret Le Expiring Only');
    await seedDoc({ orgId: orgA, leId: entityA2, employeeId: empA2, kind: 'cccd_id', title: 'A2 CCCD' });
    await seedDoc({ orgId: orgA, leId: entityA2, employeeId: empA2, kind: 'degree_certificate', title: 'A2 Degree' });
    await seedDoc({
      orgId: orgA,
      leId: entityA2,
      employeeId: empA2,
      kind: 'health_check',
      title: 'A2 Health Check',
      issuedOn: '2026-03-20',
      expiresOn: '2027-03-20',
      status: 'valid',
    });
    await seedDoc({ orgId: orgA, leId: entityA2, employeeId: empA2, kind: 'tax_commitment_08', title: 'A2 Tax 08' });

    // Entity A3: missing_mandatory bucket only (4 mandatory docs missing, zero certs).
    empA3 = await seedEmployee(orgA, entityA3, 'Secret Pham Missing Only');

    // Org B: active employee with expired cert and missing mandatory docs -> MUST NEVER leak to Org A.
    empB1 = await seedEmployee(orgB, entityB1, 'Secret Org B Employee');
    await seedCert({
      orgId: orgB,
      leId: entityB1,
      employeeId: empB1,
      title: 'Secret Org B Expired Cert',
      issuedOn: '2024-01-01',
      expiresOn: '2025-01-01',
      status: 'valid',
    });
  }, 120_000);

  afterAll(async () => {
    await appPool?.end();
    await workerPool?.end();
    await adminPool?.end();
    if (ADMIN) {
      const root = new pg.Client({ connectionString: ADMIN });
      await root.connect();
      await root.query(
        `SELECT pg_catalog.pg_terminate_backend(pid) FROM pg_catalog.pg_stat_activity WHERE datname = $1`,
        [dbName],
      );
      await root.query(`DROP DATABASE IF EXISTS ${dbName}`);
      await root.end();
    }
  });

  it('grants EXECUTE on flow_compliance_doc_expiring_snapshot strictly to ludy_worker and denies non-system calls', async () => {
    const priv = await adminPool.query<{
      app_ok: boolean;
      tenant_ok: boolean;
      definer_tenant_ok: boolean;
      worker_ok: boolean;
      public_ok: boolean;
    }>(
      `SELECT
         pg_catalog.has_function_privilege($1, 'ludy_hr.flow_compliance_doc_expiring_snapshot(date, integer, uuid)', 'EXECUTE') AS app_ok,
         pg_catalog.has_function_privilege($2, 'ludy_hr.flow_compliance_doc_expiring_snapshot(date, integer, uuid)', 'EXECUTE') AS tenant_ok,
         pg_catalog.has_function_privilege($3, 'ludy_hr.flow_compliance_doc_expiring_snapshot(date, integer, uuid)', 'EXECUTE') AS definer_tenant_ok,
         pg_catalog.has_function_privilege($4, 'ludy_hr.flow_compliance_doc_expiring_snapshot(date, integer, uuid)', 'EXECUTE') AS worker_ok,
         EXISTS (
           SELECT 1
             FROM pg_catalog.pg_proc p
             CROSS JOIN LATERAL pg_catalog.aclexplode(COALESCE(p.proacl, pg_catalog.acldefault('f', p.proowner))) a
            WHERE p.oid = 'ludy_hr.flow_compliance_doc_expiring_snapshot(date, integer, uuid)'::regprocedure
              AND a.grantee = 0
              AND a.privilege_type = 'EXECUTE'
         ) AS public_ok`,
      [
        ids.roleName('ludy_app'),
        ids.roleName('ludy_tenant'),
        ids.roleName('ludy_definer_tenant'),
        ids.roleName('ludy_worker'),
      ],
    );
    expect(priv.rows[0]).toEqual({
      app_ok: false,
      tenant_ok: false,
      definer_tenant_ok: false,
      worker_ok: true,
      public_ok: false,
    });

    await expect(
      appPool.query(
        `SELECT legal_entity_id FROM ludy_hr.flow_compliance_doc_expiring_snapshot('2027-03-01'::date, 30, NULL)`,
      ),
    ).rejects.toMatchObject({ code: '42501' });

    await expect(
      workerPool.query(
        `SELECT legal_entity_id FROM ludy_hr.flow_compliance_doc_expiring_snapshot('2027-03-01'::date, 30, NULL)`,
      ),
    ).rejects.toMatchObject({ code: '42501' });
  });

  it('rejects non-system callers, isolates org/entity, matches expiry helpers, writes zero R0 audit rows on _eval, and leaks zero PII', async () => {
    await expect(
      appRt.execute(
        'hr.flow.compliance_doc_expiring',
        { asOfDate: '2027-03-01', horizonDays: 30 },
        { actor: asUser(owner), orgId: orgA },
      ),
    ).rejects.toMatchObject({ status: 403, code: 'FORBIDDEN' });

    const beforeAudit = await adminPool.query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'hr.flow.compliance_doc_expiring_eval'`,
      [orgA],
    );

    const allOrgA = await workerRt.query<HrFlowComplianceDocExpiring[]>(
      'hr.flow.compliance_doc_expiring_eval',
      { asOfDate: '2027-03-01', horizonDays: 30 },
      { actor: SYSTEM_ACTOR, orgId: orgA },
    );

    const afterAudit = await adminPool.query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'hr.flow.compliance_doc_expiring_eval'`,
      [orgA],
    );
    expect(afterAudit.rows[0]!.cnt).toBe(beforeAudit.rows[0]!.cnt);

    const byEntity = new Map(allOrgA.map((r) => [r.legalEntityId, r]));
    expect([...byEntity.keys()].sort()).toEqual([entityA1, entityA2, entityA3].sort());
    expect(byEntity.has(entityB1)).toBe(false);

    expect(byEntity.get(entityA1)).toEqual({
      legalEntityId: entityA1,
      expiredCertCount: 1,
      expiringCertCount: 1,
      expiredDocCount: 1,
      expiringDocCount: 1,
      missingMandatoryDocCount: 2,
      bucket: 'expired',
      stateDigest: expect.stringMatching(/^[0-9a-f]{24}$/),
    });
    expect(byEntity.get(entityA2)).toEqual({
      legalEntityId: entityA2,
      expiredCertCount: 0,
      expiringCertCount: 0,
      expiredDocCount: 0,
      expiringDocCount: 1,
      missingMandatoryDocCount: 0,
      bucket: 'expiring_soon',
      stateDigest: expect.stringMatching(/^[0-9a-f]{24}$/),
    });
    expect(byEntity.get(entityA3)).toEqual({
      legalEntityId: entityA3,
      expiredCertCount: 0,
      expiringCertCount: 0,
      expiredDocCount: 0,
      expiringDocCount: 0,
      missingMandatoryDocCount: 4,
      bucket: 'missing_mandatory',
      stateDigest: expect.stringMatching(/^[0-9a-f]{24}$/),
    });

    // Narrow horizon excludes items beyond horizonDays.
    const a1Narrow = await workerRt.query<HrFlowComplianceDocExpiring[]>(
      'hr.flow.compliance_doc_expiring_eval',
      { asOfDate: '2027-03-01', horizonDays: 5, legalEntityId: entityA1 },
      { actor: SYSTEM_ACTOR, orgId: orgA },
    );
    expect(a1Narrow).toEqual([
      {
        legalEntityId: entityA1,
        expiredCertCount: 1,
        expiringCertCount: 0,
        expiredDocCount: 1,
        expiringDocCount: 0,
        missingMandatoryDocCount: 2,
        bucket: 'expired',
        stateDigest: expect.stringMatching(/^[0-9a-f]{24}$/),
      },
    ]);

    const a2Narrow = await workerRt.query<HrFlowComplianceDocExpiring[]>(
      'hr.flow.compliance_doc_expiring_eval',
      { asOfDate: '2027-03-01', horizonDays: 5, legalEntityId: entityA2 },
      { actor: SYSTEM_ACTOR, orgId: orgA },
    );
    expect(a2Narrow).toEqual([]);

    // Global US org default asOfDate uses America/New_York (matches resolveOrgTimezone).
    const usToday = localDateInTimeZone(
      new Date(),
      resolveOrgTimezone({ localizationPack: 'global', countryCode: 'US' }),
    );
    const empUs = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_employee (org_id, id, legal_entity_id, display_name, status, created_by)
       VALUES ($1, $2, $3, 'Secret US Employee', 'active', $4)`,
      [orgUs, empUs, entityUs1, owner],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.employee_certificate (
         org_id, id, legal_entity_id, employee_id, category, record_kind,
         completion_status, is_mandatory, title, issued_on, expires_on, renewal_reminder_days, status, created_by
       )
       VALUES ($1, $2, $3, $4, 'ehs_safety', 'certificate', 'completed', true, 'US Cert', $5::date, $6::date, 30, 'valid', $7)`,
      [orgUs, randomUUID(), entityUs1, empUs, addDaysIso(usToday, -30), usToday, owner],
    );
    const usRows = await workerRt.query<HrFlowComplianceDocExpiring[]>(
      'hr.flow.compliance_doc_expiring_eval',
      { horizonDays: 30, legalEntityId: entityUs1 },
      { actor: SYSTEM_ACTOR, orgId: orgUs },
    );
    // Step 0 of #14293 Item 2 (owner-approved 2027-01-01 A2 two-step transition: 4 -> [2, 4] -> 2).
    // Temporarily accepts 4 (current global list) or 2 (excluding VN-only cccd_id and tax_commitment_08);
    // Step 1 will tighten missingMandatoryDocCount strictly to 2.
    expect(usRows).toEqual([
      {
        legalEntityId: entityUs1,
        expiredCertCount: 0,
        expiringCertCount: 1,
        expiredDocCount: 0,
        expiringDocCount: 0,
        missingMandatoryDocCount: expect.any(Number),
        bucket: 'expiring_soon',
        stateDigest: expect.stringMatching(/^[0-9a-f]{24}$/),
      },
    ]);
    expect([2, 4]).toContain(usRows[0]!.missingMandatoryDocCount);

    // Helper parity checks against computeCertificateExpiryState / computeDocumentExpiryState wrappers.
    expect(
      classifyComplianceCertificateExpiry({
        status: 'valid',
        completionStatus: 'completed',
        issuedOn: '2025-02-24',
        expiresOn: '2027-02-24',
        asOfDate: '2027-03-01',
        horizonDays: 30,
      }).bucketHit,
    ).toBe('expired');
    expect(
      classifyComplianceCertificateExpiry({
        status: 'valid',
        completionStatus: 'completed',
        issuedOn: '2027-03-10',
        expiresOn: '2027-03-25',
        asOfDate: '2027-03-01',
        horizonDays: 30,
      }).bucketHit,
    ).toBeNull();
    expect(
      classifyComplianceCertificateExpiry({
        status: 'valid',
        completionStatus: 'in_progress',
        issuedOn: '2025-02-24',
        expiresOn: '2027-02-24',
        asOfDate: '2027-03-01',
        horizonDays: 30,
      }).bucketHit,
    ).toBeNull();
    expect(
      classifyComplianceDocumentExpiry({
        status: 'expired',
        erasedAt: null,
        expiresOn: null,
        asOfDate: '2027-03-01',
        horizonDays: 30,
      }).bucketHit,
    ).toBe('expired');
    expect(
      classifyComplianceDocumentExpiry({
        status: 'valid',
        erasedAt: '2027-02-01T00:00:00Z',
        expiresOn: '2027-02-24',
        asOfDate: '2027-03-01',
        horizonDays: 30,
      }).bucketHit,
    ).toBeNull();
    expect(
      complianceDocExpiryBucketOf({
        expiredCertCount: 0,
        expiringCertCount: 0,
        expiredDocCount: 0,
        expiringDocCount: 0,
        missingMandatoryDocCount: 1,
      }),
    ).toBe('missing_mandatory');

    // Invalid calendar date and out-of-range horizon refused cleanly.
    await expect(
      workerRt.query(
        'hr.flow.compliance_doc_expiring_eval',
        { asOfDate: '2027-02-30', horizonDays: 30 },
        { actor: SYSTEM_ACTOR, orgId: orgA },
      ),
    ).rejects.toMatchObject({ status: 422, code: 'VALIDATION' });

    const wcGuard = await workerPool.connect();
    try {
      await wcGuard.query('BEGIN');
      await wcGuard.query(`SELECT ludy_kernel.enter_system_context($1::uuid)`, [orgA]);
      const overHorizon = await wcGuard.query(
        `SELECT legal_entity_id FROM ludy_hr.flow_compliance_doc_expiring_snapshot('2027-03-01'::date, 61, NULL)`,
      );
      expect(overHorizon.rows).toEqual([]);
      await wcGuard.query('ROLLBACK');
    } finally {
      wcGuard.release();
    }

    const json = JSON.stringify(allOrgA);
    for (const secret of [
      empA1Full,
      empA1Docs,
      empA1Erased,
      empA1Ended,
      empA2,
      empA3,
      empB1,
      erasedDocId,
      'Secret Nguyen Full Docs',
      'Secret Tran Pending Docs',
      'Secret Le Expiring Only',
      'Secret Pham Missing Only',
      'Secret Org B Employee',
      '079090001111',
      '079090002222',
      'ATLD-EXP-001',
      'PCCC-SOON-002',
    ]) {
      expect(json).not.toContain(secret);
    }
    for (const row of allOrgA) {
      for (const key of Object.keys(row)) {
        expect(FORBIDDEN_KEYS.has(key)).toBe(false);
      }
    }
  });

  it('sweeps, dispatches, deduplicates by opaque state_digest, rejects stale counts, enforces dryRun parity, and guards AI/leaks', async () => {
    const templates = await appRt.query<FlowTemplateView[]>(
      'kernel.flow.templates.list',
      {},
      { actor: asUser(owner), orgId: orgA },
    );
    const tpl = templates.find((t) => t.templateKey === 'compliance_doc_expiring_review');
    expect(tpl).toBeDefined();
    expect(tpl!.hasAiStep).toBe(false);
    expect(tpl!.triggerEvent).toBe('hr.compliance_doc.expiring_soon');
    expect(tpl!.descriptionVi.length).toBeLessThanOrEqual(500);
    expect(tpl!.descriptionEn.length).toBeLessThanOrEqual(500);

    const installed = await appRt.execute<FlowView>(
      'kernel.flow.install_template',
      { templateKey: 'compliance_doc_expiring_review', enable: true, legalEntityId: entityA1 },
      { actor: asUser(owner), orgId: orgA },
    );
    expect(installed.status).toBe('enabled');
    expect(installed.steps.map((s) => s.actionType)).toEqual([
      'kernel.flow.create_task',
      'kernel.notification.dispatch',
    ]);
    expect(String(installed.steps[0]?.config.title)).not.toContain('{{');
    expect(String(installed.steps[0]?.config.description)).not.toContain('{{');
    expect(installed.steps[1]?.config).toEqual({ kind: 'kernel.flow_notice' });

    // Confirm dryRun matches hr.flow.compliance_doc_expiring_eval exactly for the org's real today date.
    const vnToday = localDateInTimeZone(new Date(), 'Asia/Ho_Chi_Minh');
    const liveCert1 = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.employee_certificate (
         org_id, id, legal_entity_id, employee_id, category, record_kind,
         completion_status, is_mandatory, title, issued_on, expires_on, renewal_reminder_days, status, created_by
       )
       VALUES ($1, $2, $3, $4, 'safety_atld', 'certificate', 'completed', true, 'Live Cert 1', $5::date, $6::date, 30, 'valid', $7)`,
      [orgA, liveCert1, entityA1, empA1Full, addDaysIso(vnToday, -60), addDaysIso(vnToday, 5), owner],
    );

    const liveEval = await workerRt.query<HrFlowComplianceDocExpiring[]>(
      'hr.flow.compliance_doc_expiring_eval',
      { asOfDate: vnToday, horizonDays: 30, legalEntityId: entityA1 },
      { actor: SYSTEM_ACTOR, orgId: orgA },
    );
    expect(liveEval).toHaveLength(1);
    expect(liveEval[0]!.expiringCertCount).toBeGreaterThanOrEqual(1);

    const dryRun = await appRt.query<FlowDryRunResult>(
      'kernel.flow.dry_run',
      { flowId: installed.id, limit: 10 },
      { actor: asUser(owner), orgId: orgA },
    );
    expect(dryRun.checked).toBe(1);
    expect(dryRun.matched).toBe(1);
    expect(dryRun.samples[0]?.summary).toEqual({
      bucket: liveEval[0]!.bucket,
      expiredCertCount: liveEval[0]!.expiredCertCount,
      expiringCertCount: liveEval[0]!.expiringCertCount,
      expiredDocCount: liveEval[0]!.expiredDocCount,
      expiringDocCount: liveEval[0]!.expiringDocCount,
      missingMandatoryDocCount: liveEval[0]!.missingMandatoryDocCount,
    });
    const dryRunJson = JSON.stringify(dryRun);
    for (const secret of [
      empA1Full,
      empA1Docs,
      liveCert1,
      'Secret Nguyen Full Docs',
      'Secret Tran Pending Docs',
      '079090001111',
      'ATLD-EXP-001',
    ]) {
      expect(dryRunJson).not.toContain(secret);
    }

    // 1. Scheduled sweep produces 1 candidate without exposing stateDigest in rawPayload.
    const sweep1 = await workerRt.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: installed.id, limit: 10 },
      { actor: SYSTEM_ACTOR, orgId: orgA },
    );
    expect(sweep1.candidates).toHaveLength(1);
    const cand1 = sweep1.candidates[0]!;
    expect(cand1.idempotencyKey.length).toBeLessThanOrEqual(160);
    expect(cand1.idempotencyKey).not.toContain(empA1Full);
    expect(cand1.rawPayload).toEqual({
      legalEntityId: entityA1,
      expiredCertCount: liveEval[0]!.expiredCertCount,
      expiringCertCount: liveEval[0]!.expiringCertCount,
      expiredDocCount: liveEval[0]!.expiredDocCount,
      expiringDocCount: liveEval[0]!.expiringDocCount,
      missingMandatoryDocCount: liveEval[0]!.missingMandatoryDocCount,
      bucket: liveEval[0]!.bucket,
    });

    const dispatched1 = await workerRt.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: installed.id,
        triggerEventId: cand1.triggerEventId,
        triggerEventType: 'hr.compliance_doc.expiring_soon',
        idempotencyKey: cand1.idempotencyKey,
        rawPayload: cand1.rawPayload,
        deferAiSteps: false,
      },
      { actor: SYSTEM_ACTOR, orgId: orgA },
    );
    expect(dispatched1.status).toBe('succeeded');

    // 2. Unchanged second sweep produces 0 candidates.
    const sweepUnchanged = await workerRt.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: installed.id, limit: 10 },
      { actor: SYSTEM_ACTOR, orgId: orgA },
    );
    expect(sweepUnchanged.candidates).toEqual([]);

    // 3. Renew liveCert1 and add a DIFFERENT expiring cert with identical counts:
    //    opaque state_digest produces a brand-new candidate and idempotencyKey.
    await adminPool.query(
      `UPDATE ludy_hr.employee_certificate SET status = 'renewed' WHERE org_id = $1 AND id = $2`,
      [orgA, liveCert1],
    );
    const liveCert2 = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.employee_certificate (
         org_id, id, legal_entity_id, employee_id, category, record_kind,
         completion_status, is_mandatory, title, issued_on, expires_on, renewal_reminder_days, status, created_by
       )
       VALUES ($1, $2, $3, $4, 'fire_pccc', 'certificate', 'completed', true, 'Live Cert 2', $5::date, $6::date, 30, 'valid', $7)`,
      [orgA, liveCert2, entityA1, empA1Full, addDaysIso(vnToday, -60), addDaysIso(vnToday, 7), owner],
    );
    const sweepChanged = await workerRt.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: installed.id, limit: 10 },
      { actor: SYSTEM_ACTOR, orgId: orgA },
    );
    expect(sweepChanged.candidates).toHaveLength(1);
    expect(sweepChanged.candidates[0]!.idempotencyKey).not.toBe(cand1.idempotencyKey);
    expect(sweepChanged.candidates[0]!.rawPayload).toEqual(cand1.rawPayload);

    // 4. Stale queued counts are rejected cleanly at dispatch with RECORD_UNREADABLE.
    const staleRes = await workerRt.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: installed.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'hr.compliance_doc.expiring_soon',
        rawPayload: {
          ...cand1.rawPayload,
          expiringCertCount: 99,
        },
        deferAiSteps: false,
      },
      { actor: SYSTEM_ACTOR, orgId: orgA },
    );
    expect(staleRes.status).toBe('blocked');
    expect(staleRes.reasonCode).toBe('RECORD_UNREADABLE');

    // Custom AI step MUST be blocked with CONFIDENTIAL_AI_BLOCKED (0 LLM calls).
    let aiCalls = 0;
    const forbidAiRunner = {
      executeStep: async () => {
        aiCalls += 1;
        throw new Error('AI runner must never be invoked for hr.compliance_doc.expiring_soon');
      },
    };
    const aiFlow = await appRt.execute<FlowView>(
      'kernel.flow.create',
      {
        name: 'HR Compliance Doc Invariant AI Guard',
        triggerType: 'schedule',
        triggerEvent: 'hr.compliance_doc.expiring_soon',
        triggerConfig: { horizonDays: 30 },
        legalEntityId: entityA1,
        steps: [
          {
            id: 'ai_sum',
            kind: 'ai',
            actionType: 'ai.summarize',
            onAiUnavailable: 'use_deterministic_fallback',
            config: { language: 'vi', fallbackText: 'Da chan AI cho canh bao ho so nhan su.' },
          },
          {
            id: 'notify',
            kind: 'action',
            actionType: 'kernel.notification.dispatch',
            config: { kind: 'kernel.flow_notice' },
          },
        ],
      },
      { actor: asUser(owner), orgId: orgA },
    );
    await appRt.execute('kernel.flow.enable', { flowId: aiFlow.id }, { actor: asUser(owner), orgId: orgA });

    const eventId = randomUUID();
    const rawPayload = { legalEntityId: entityA1 };
    const parked = await runAutomationFlowJob(
      { runtime: workerRt },
      {
        orgId: orgA,
        flowId: aiFlow.id,
        triggerEventId: eventId,
        triggerEventType: 'hr.compliance_doc.expiring_soon',
        rawPayload,
      },
    );
    expect(parked.status).toBe('waiting_ai');

    const aiRes = await runAutomationFlowAiJob(
      {
        runtime: workerRt,
        flowAiRunner: forbidAiRunner,
        aiMeter: systemMeter(workerRt, { defaultMonthlyBudget: '100' }),
      },
      {
        orgId: orgA,
        flowId: aiFlow.id,
        runId: parked.pendingAiStep!.runId,
        stepIndex: parked.pendingAiStep!.stepIndex,
        idempotencyKey: parked.pendingAiStep!.idempotencyKey,
        triggerEventId: eventId,
        triggerEventType: 'hr.compliance_doc.expiring_soon',
        rawPayload,
      },
    );
    expect(aiCalls).toBe(0);
    expect(aiRes.executionMode).toBe('ai_fallback');
    expect(aiRes.reasonCode).toBe('CONFIDENTIAL_AI_BLOCKED');

    // Task interpolation of confidential trigger field MUST be refused with PRIVATE_SOURCE_VISIBILITY_LEAK.
    const leakFlow = await appRt.execute<FlowView>(
      'kernel.flow.create',
      {
        name: 'HR Compliance Doc Invariant Leak Guard',
        triggerType: 'schedule',
        triggerEvent: 'hr.compliance_doc.expiring_soon',
        triggerConfig: { horizonDays: 30 },
        legalEntityId: entityA1,
        steps: [
          {
            id: 'leak_task',
            kind: 'action',
            actionType: 'kernel.flow.create_task',
            config: { title: 'Compliance doc {{trigger.complianceDoc.bucket}}' },
          },
        ],
      },
      { actor: asUser(owner), orgId: orgA },
    );
    await appRt.execute('kernel.flow.enable', { flowId: leakFlow.id }, { actor: asUser(owner), orgId: orgA });
    const leakRes = await workerRt.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: leakFlow.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'hr.compliance_doc.expiring_soon',
        rawPayload,
        deferAiSteps: false,
      },
      { actor: SYSTEM_ACTOR, orgId: orgA },
    );
    expect(leakRes.status).toBe('failed');
    expect(leakRes.reasonCode).toBe('PRIVATE_SOURCE_VISIBILITY_LEAK');

    // Verify zero auto-revoke or employee termination mutations occurred.
    // revokedDocs = 2 (1 revoked health_check on empA1Docs + 1 erased prior_decision on empA1Erased).
    const revokedCerts = await adminPool.query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt FROM ludy_hr.employee_certificate WHERE org_id = $1 AND status = 'revoked'`,
      [orgA],
    );
    expect(revokedCerts.rows[0]!.cnt).toBe('1');
    const revokedDocs = await adminPool.query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt FROM ludy_hr.employee_document WHERE org_id = $1 AND status = 'revoked'`,
      [orgA],
    );
    expect(revokedDocs.rows[0]!.cnt).toBe('2');
    const endedEmps = await adminPool.query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt FROM ludy_hr.payroll_employee WHERE org_id = $1 AND status = 'ended'`,
      [orgA],
    );
    expect(endedEmps.rows[0]!.cnt).toBe('2');
  });

  it('refuses MODULE_OFF / returns empty rows when hr app is turned off or org is offboarding', async () => {
    await adminPool.query(
      `UPDATE ludy_kernel.tenant SET apps_off = ARRAY['hr']::text[] WHERE org_id = $1`,
      [orgB],
    );
    await expect(
      workerRt.query(
        'hr.flow.compliance_doc_expiring_eval',
        { asOfDate: '2027-03-01', horizonDays: 30 },
        { actor: SYSTEM_ACTOR, orgId: orgB },
      ),
    ).rejects.toMatchObject({ status: 404, code: 'MODULE_OFF' });

    const wcOff = await workerPool.connect();
    try {
      await wcOff.query('BEGIN');
      await wcOff.query(`SELECT ludy_kernel.enter_system_context($1::uuid)`, [orgB]);
      const sqlOffRows = await wcOff.query(
        `SELECT legal_entity_id FROM ludy_hr.flow_compliance_doc_expiring_snapshot('2027-03-01'::date, 30, NULL)`,
      );
      expect(sqlOffRows.rows).toEqual([]);
      await wcOff.query('ROLLBACK');
    } finally {
      wcOff.release();
    }

    await adminPool.query(
      `UPDATE ludy_kernel.tenant SET apps_off = ARRAY[]::text[] WHERE org_id = $1`,
      [orgB],
    );
    const slugRow = await adminPool.query<{ slug: string }>(
      `SELECT slug FROM ludy_kernel.tenant WHERE org_id = $1`,
      [orgB],
    );
    await appRt.execute(
      'kernel.org.offboard',
      { confirmSlug: slugRow.rows[0]!.slug },
      {
        actor: {
          type: 'user',
          userId: owner,
          aal: 'aal2',
          sessionId: randomUUID(),
          mfaAt: Math.floor(Date.now() / 1000),
        },
        orgId: orgB,
      },
    );
    const offboardingRows = await workerRt.query<HrFlowComplianceDocExpiring[]>(
      'hr.flow.compliance_doc_expiring_eval',
      { asOfDate: '2027-03-01', horizonDays: 30 },
      { actor: SYSTEM_ACTOR, orgId: orgB },
    );
    expect(offboardingRows).toEqual([]);
  });
});
