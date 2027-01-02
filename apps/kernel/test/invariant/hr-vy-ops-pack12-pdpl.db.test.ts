// SPDX-License-Identifier: AGPL-3.0-only
// Self-contained PostgreSQL 17 security, RBAC, and PDPL invariant suite for Vy-to-HR Pack #12
// (`certificates_and_discipline_compliance_pack`, #14414 / PR #14422):
// - Direct k-anonymity (k >= 2) and complementary suppression across:
//   - `certificates.validCount`, `expired`, `expiredMandatory`, `expiringWithinHorizon`,
//     `expiring30d`, `expiring60d`, `missingEvidence`, `missingEvidenceMandatory`, and
//     `employeesWithoutValidCert`.
//   - Binary complements against `validCount` (`valid - expired`, `valid - expiredMandatory`,
//     `valid - expiringHorizon`, `valid - missingEvidence`, `valid - missingEvidenceMandatory`),
//     paired mandatory/non-mandatory complements (`expired - expiredMandatory`,
//     `missingEvidence - missingEvidenceMandatory`), and 3-way union complements
//     (`valid - expired - expiringHorizon`).
//   - Nested window delta and `outer.employeeCount - inner.employeeCount === 1` set-difference
//     suppression across `{30, 60, horizonDays}` plus equal-window synchronization.
//   - Union-of-hidden-employees complementary suppression across `categories[]` and `byForm[]`
//     when one employee owns records across multiple suppressed categories/forms.
//   - `discipline.active`, `expungementDueNow`, `expungementUpcoming`, `missingHearingMetadata`,
//     per-form complements, 3-way union complements (`active - dueNow - upcoming`), and
//     `active.employeeCount - subset.employeeCount === 1`, while keeping `expunged` (k >= 2)
//     independent of `discipline.suppressed`.
// - `erased_at IS NULL` exclusion across certificates and discipline (and `erasedExcludedCount`),
//   plus exclusion of `renewed`/`revoked` certificates (`in_progress` excluded from expired/expiring
//   counts only; still counted in `validCount`) and `revoked` discipline rows.
// - Global-pack (`localization_pack = 'global'`, `country_code = 'US'`) vs VN pack parity using
//   org-timezone calendar date (`localDateInTimeZone(new Date(), resolveOrgTimezone(...))`).
//   (Uses live wall-clock time to avoid fake-timer skew against PostgreSQL `now()`, so it verifies
//   Global categories/flags/EN task staging without forcing a VN-vs-US midnight boundary.)
// - Strict zero-PII boundary: zero employee names, issuers, certificate numbers, cert titles/notes,
//   revoke reasons, evidence filenames/SHA-256 hashes, discipline titles/summaries/hearing
//   references, sealed values, UUIDs, or suppressed counts.
// - RBAC and tenancy denials matching `hr_operations_pulse` semantics: member, viewer, cross-admin
//   `expectedOwnerUserId`, NULL `expectedOwnerUserId`, real company/member MCP grants, real
//   `member_vy` agent context, cross-org `legalEntityId`, and same-org multi-entity isolation.
// - Optional `stageTasks: true` creates strictly one generic zero-count admin-only reminder (VI/EN),
//   with zero DB side effects otherwise.
// Part of the invariant suite (docs/security/invariant-suite.md): imports only code under
// test and ./fixtures/.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  HR_VY_OPS_DISPATCH_COMMAND,
  HR_VY_OPS_READINESS_QUERY,
  localDateInTimeZone,
  resolveOrgTimezone,
  vietnamToday,
  type HrVyOpsDispatchResult,
  type HrVyOpsReadinessResult,
} from '@ludy/kernel-contract';
import { DomainError, Runtime, memberVyRuntime, type UserActor } from '@ludy/kernel-runtime';
import { hrCommands, hrQueries } from '@ludy/mod-hr';
import {
  createDbPool,
  createRawPool,
  dropTestDatabase,
  resolveDbIdentifiers,
  setActiveRolePasswords,
  type DbIdentifiers,
} from './fixtures/db-identifiers.ts';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

type Pack12 = Extract<
  HrVyOpsDispatchResult['pack'],
  { kind: 'certificates_and_discipline_compliance_pack' }
>;

const SUPPRESSED_CELL = {
  suppressed: true,
  recordCount: null,
  employeeCount: null,
} as const;

function addDaysIso(baseIso: string, delta: number): string {
  const [y, m, d] = baseIso.split('-').map(Number);
  return new Date(Date.UTC(y!, m! - 1, d! + delta)).toISOString().slice(0, 10);
}

suite('invariant: Vy-to-HR Pack #12 PDPL suppression and RBAC (#14435)', () => {
  const dbName = `ludy_inv_hr_vy_p12_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
  let adminUrl = '';
  let ids: DbIdentifiers | undefined;
  let adminPool: pg.Pool;
  let appPool: pg.Pool;
  let workerPool: pg.Pool;
  let rt: Runtime;
  let workerRt: Runtime;

  let owner = '';
  let adminA = '';
  let adminB = '';
  let member = '';
  let viewer = '';
  let otherOwner = '';

  const asUser = (userId: string): UserActor => ({ type: 'user', userId, aal: 'aal1' });
  const companyMcp = (userId: string, grantId: string): UserActor => ({
    type: 'user',
    userId,
    aal: 'aal1',
    mcp: {
      grantId,
      clientId: `client-${grantId}`,
      clientName: 'Vy MCP',
      scopes: ['ludy.read'],
      kind: 'company',
    },
  });
  const memberMcp = (userId: string, grantId: string): UserActor => ({
    type: 'user',
    userId,
    aal: 'aal1',
    mcp: {
      grantId,
      clientId: `client-${grantId}`,
      clientName: 'Member MCP',
      scopes: ['ludy.read'],
      kind: 'member',
    },
  });

  async function expectRefused(
    promise: Promise<unknown>,
    status: number,
    code?: string,
  ): Promise<DomainError> {
    try {
      await promise;
    } catch (err) {
      expect(err).toBeInstanceOf(DomainError);
      const de = err as DomainError;
      expect(de.status).toBe(status);
      if (code !== undefined) expect(de.code).toBe(code);
      return de;
    }
    throw new Error(`Expected DomainError(${status}${code ? `, ${code}` : ''}) but call resolved`);
  }

  function expectPack12(res: HrVyOpsDispatchResult): Pack12 {
    expect(res.pack.kind).toBe('certificates_and_discipline_compliance_pack');
    if (res.pack.kind !== 'certificates_and_discipline_compliance_pack') {
      throw new Error(
        `Expected certificates_and_discipline_compliance_pack, got ${res.pack.kind}`,
      );
    }
    return res.pack;
  }

  function assertNoSecrets(payload: unknown, secrets: readonly string[], label: string): void {
    const serialized = JSON.stringify(payload);
    for (const secret of secrets) {
      expect(serialized, `${label} leaked forbidden value: ${secret}`).not.toContain(secret);
    }
  }

  // Fresh owner per org avoids hitting the org_create_per_day = 5 limit.
  async function createCaseOrg(
    name: string,
  ): Promise<{ orgId: string; entityId: string; caseOwner: string }> {
    const db = createDb(appPool);
    const caseOwner = await upsertIdentity(db, {
      issuer: 'inv-hr-vy-pack12-14435',
      subject: `case-owner-${randomUUID()}`,
      email: `case-owner-${randomUUID().slice(0, 8)}@inv-pack12.test`,
      name: null,
    });
    const { orgId } = await createOrg(rt, asUser(caseOwner), name);
    const entityId = (
      await adminPool.query<{ id: string }>(
        `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default = true LIMIT 1`,
        [orgId],
      )
    ).rows[0]!.id;
    return { orgId, entityId, caseOwner };
  }

  async function seedEvidenceFile(
    orgId: string,
    entityId: string,
    createdBy: string,
    shaHex: string,
    filename: string,
  ): Promise<string> {
    const fileId = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_kernel.file
         (org_id, id, sha256, storage_key, generation, filename, content_type, size_bytes, source, upload_entity_id, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, 'application/pdf', 2048, 'hr_evidence', $7, $8)`,
      [orgId, fileId, shaHex, `org/${orgId}/${shaHex}`, `content:${shaHex}`, filename, entityId, createdBy],
    );
    return fileId;
  }

  beforeAll(async () => {
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    try {
      await root.query(`CREATE DATABASE ${dbName}`);
    } finally {
      await root.end();
    }

    const base = new URL(ADMIN);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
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

    adminPool = createRawPool({ connectionString: adminUrl, max: 4 }, ids);
    appPool = createDbPool({ connectionString: appUrl.toString(), max: 6 }, ids);
    workerPool = createDbPool({ connectionString: workerUrl.toString(), max: 4 }, ids);

    const appDb = createDb(appPool);
    rt = new Runtime(appDb, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...hrCommands],
      queries: [...kernelQueries({ inboundDomain: 'in.test' }), ...hrQueries],
    });
    const workerDb = createDb(workerPool);
    workerRt = new Runtime(workerDb, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...hrCommands],
      queries: [...kernelQueries({ inboundDomain: 'in.test' }), ...hrQueries],
    });

    const mkUser = (tag: string) =>
      upsertIdentity(appDb, {
        issuer: 'inv-hr-vy-pack12-14435',
        subject: `${tag}-${randomUUID()}`,
        email: `${tag}-${randomUUID().slice(0, 8)}@inv-pack12.test`,
        name: null,
      });

    owner = await mkUser('owner');
    adminA = await mkUser('admin-a');
    adminB = await mkUser('admin-b');
    member = await mkUser('member');
    viewer = await mkUser('viewer');
    otherOwner = await mkUser('other-owner');
  }, 120_000);

  afterAll(async () => {
    await Promise.all([workerPool?.end(), appPool?.end(), adminPool?.end()]);
    if (!ADMIN) return;
    await dropTestDatabase(ADMIN, dbName);
  }, 60_000);

  it('Case 1: enforces k-anonymity, erased_at IS NULL, non-valid status exclusion, zero PII, independent expunged visibility, zero DB side effects, and generic zero-count VI task staging', async () => {
    const { orgId } = await createOrg(rt, asUser(owner), 'Inv Pack12 Main Org');
    const entityId = (
      await adminPool.query<{ id: string }>(
        `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default = true LIMIT 1`,
        [orgId],
      )
    ).rows[0]!.id;

    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'admin')`,
      [orgId, adminA],
    );

    const readiness = await rt.query<HrVyOpsReadinessResult>(
      HR_VY_OPS_READINESS_QUERY,
      {},
      { actor: asUser(adminA), orgId },
    );
    expect(readiness.appEnabled).toBe(true);
    expect(readiness.supportedPacks).toContain('certificates_and_discipline_compliance_pack');

    const todayVn = vietnamToday(new Date());
    const e1 = randomUUID();
    const e2 = randomUUID();
    const e3 = randomUUID();
    const eErased = randomUUID();
    const secretIssuer = 'Secret Issuer Agency 14435';
    const secretCertNo = 'CERT-NO-SECRET-14435';
    const secretCertNote = 'Private cert memo 14435';
    const secretCertRevoke = 'Secret cert revoke reason 14435';
    const secretDiscTitle = 'Private Discipline Title 14435';
    const secretDiscSummary = 'Confidential Art 122 narrative 14435';
    const secretHearingRef = 'HEARING-REF-SECRET-14435';
    const secretSealedId = 'ludy:s1:00000000-0000-4000-8000-000000000012:id1';

    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_employee
         (org_id, id, legal_entity_id, display_name, status, ended_on, erased_at, national_id_sealed, created_by)
       VALUES
         ($1, $2, $6, 'Secret Cert Emp One 14435', 'active', NULL, NULL, $8, $7),
         ($1, $3, $6, 'Secret Cert Emp Two 14435', 'active', NULL, NULL, NULL, $7),
         ($1, $4, $6, 'Secret Cert Emp Three 14435', 'active', NULL, NULL, NULL, $7),
         ($1, $5, $6, 'Erased Cert Emp 14435', 'ended', '2010-01-01'::date, NULL, NULL, $7)`,
      [orgId, e1, e2, e3, eErased, entityId, owner, secretSealedId],
    );

    const certAtldId = randomUUID();
    const certPccc1Id = randomUUID();
    const certPccc2Id = randomUUID();
    const certRevokedId = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.employee_certificate
         (org_id, id, legal_entity_id, employee_id, category, record_kind, completion_status, is_mandatory,
          title, issuer, certificate_no, issued_on, expires_on, note, status,
          revoked_at, revoked_by, revoke_reason, created_by)
       VALUES
         ($1, $2, $9, $10, 'safety_atld', 'certificate', 'completed', true,
          'Secret ATLD 14435', $14, $15, $18::date, $19::date, $16, 'valid',
          NULL, NULL, NULL, $22),
         ($1, $3, $9, $11, 'fire_pccc', 'certificate', 'completed', false,
          'Secret PCCC 1 14435', $14, NULL, $18::date, $20::date, NULL, 'valid',
          NULL, NULL, NULL, $22),
         ($1, $4, $9, $12, 'fire_pccc', 'certificate', 'completed', false,
          'Secret PCCC 2 14435', $14, NULL, $18::date, $21::date, NULL, 'valid',
          NULL, NULL, NULL, $22),
         ($1, $5, $9, $11, 'training_course', 'training', 'in_progress', false,
          'In Progress Course 14435', NULL, NULL, $18::date, $19::date, NULL, 'valid',
          NULL, NULL, NULL, $22),
         ($1, $6, $9, $13, 'training_course', 'training', 'completed', false,
          'Erased Training 14435', NULL, NULL, $18::date, $19::date, NULL, 'valid',
          NULL, NULL, NULL, $22),
         ($1, $7, $9, $10, 'safety_atld', 'certificate', 'completed', true,
          'Old Renewed 14435', NULL, NULL, $18::date, $19::date, NULL, 'renewed',
          NULL, NULL, NULL, $22),
         ($1, $8, $9, $10, 'safety_atld', 'certificate', 'completed', true,
          'Revoked ATLD 14435', $14, $15, $18::date, $19::date, NULL, 'revoked',
          pg_catalog.now(), $22, $17, $22)`,
      [
        orgId,
        certAtldId,
        certPccc1Id,
        certPccc2Id,
        randomUUID(),
        randomUUID(),
        randomUUID(),
        certRevokedId,
        entityId,
        e1,
        e2,
        e3,
        eErased,
        secretIssuer,
        secretCertNo,
        secretCertNote,
        secretCertRevoke,
        addDaysIso(todayVn, -400),
        addDaysIso(todayVn, -10),
        addDaysIso(todayVn, 15),
        addDaysIso(todayVn, 45),
        owner,
      ],
    );

    const discActiveId = randomUUID();
    const discErasedId = randomUUID();
    // Insert discipline rows for eErased before stamping erased_at (insert guard).
    await adminPool.query(
      `INSERT INTO ludy_hr.employee_recognition_discipline
         (org_id, id, legal_entity_id, employee_id, entry_kind, discipline_form, title, summary,
          issued_on, hearing_held_on, hearing_reference, expunged_after_on, expunged_at, expunged_by,
          status, recorded_by)
       VALUES
         ($1, $2, $6, $7, 'discipline', 'khien_trach', $10, $11,
          $13::date, NULL, $12, NULL, NULL, NULL, 'active', $14),
         ($1, $3, $6, $9, 'discipline', 'khien_trach', 'Erased disc 14435', NULL,
          $13::date, NULL, NULL, NULL, NULL, NULL, 'active', $14),
         ($1, $4, $6, $8, 'discipline', 'khien_trach', 'Expunged disc 2 14435', NULL,
          $13::date, $13::date, 'EXP-REF-2-14435', $13::date, pg_catalog.now(), $14, 'expunged', $14),
         ($1, $5, $6, $15, 'discipline', 'khien_trach', 'Expunged disc 3 14435', NULL,
          $13::date, $13::date, 'EXP-REF-3-14435', $13::date, pg_catalog.now(), $14, 'expunged', $14)`,
      [
        orgId,
        discActiveId,
        discErasedId,
        randomUUID(),
        randomUUID(),
        entityId,
        e1,
        e2,
        eErased,
        secretDiscTitle,
        secretDiscSummary,
        secretHearingRef,
        addDaysIso(todayVn, -120),
        owner,
        e3,
      ],
    );
    await adminPool.query(
      `UPDATE ludy_hr.payroll_employee SET erased_at = pg_catalog.now() WHERE org_id = $1 AND id = $2`,
      [orgId, eErased],
    );

    const res = await rt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      {
        kind: 'certificates_and_discipline_compliance_pack',
        legalEntityId: entityId,
        horizonDays: 60,
        stageTasks: true,
        language: 'vi',
      },
      { actor: asUser(adminA), orgId, idempotencyKey: `inv-p12-c1-${randomUUID().slice(0, 8)}` },
    );

    expect(res.autoApproved).toBe(0);
    expect(res.autoTerminated).toBe(0);
    expect(res.outboundSendsCreated).toBe(0);
    expect(res.requiresHumanApproval).toBe(true);
    expect(res.stagedTaskIds).toHaveLength(1);

    assertNoSecrets(
      res,
      [
        'Secret Cert Emp One 14435',
        'Secret Cert Emp Two 14435',
        'Secret Cert Emp Three 14435',
        'Erased Cert Emp 14435',
        secretIssuer,
        secretCertNo,
        secretCertNote,
        secretCertRevoke,
        'Secret ATLD 14435',
        'Secret PCCC 1 14435',
        'Secret PCCC 2 14435',
        'In Progress Course 14435',
        'Erased Training 14435',
        'Old Renewed 14435',
        'Revoked ATLD 14435',
        secretDiscTitle,
        secretDiscSummary,
        secretHearingRef,
        'Erased disc 14435',
        'Expunged disc 2 14435',
        'EXP-REF-2-14435',
        'EXP-REF-3-14435',
        'ludy:s1:',
        secretSealedId,
        e1,
        e2,
        e3,
        eErased,
        certAtldId,
        certPccc1Id,
        certPccc2Id,
        certRevokedId,
        discActiveId,
        discErasedId,
      ],
      'Case 1 Pack #12 result',
    );

    // Generic zero-count VI reminder only (unassigned org-visible task must hold zero HR counts/PII).
    const taskRowVi = (
      await adminPool.query<{ title: string; description: string; assignee_position_id: string | null }>(
        `SELECT title, description, assignee_position_id FROM ludy_kernel.task WHERE org_id = $1 AND id = $2`,
        [orgId, res.stagedTaskIds[0]!],
      )
    ).rows[0]!;
    expect(taskRowVi.assignee_position_id).toBeNull();
    expect(taskRowVi.title).not.toMatch(/\d/);
    expect(taskRowVi.description).not.toMatch(/\d/);
    assertNoSecrets(
      taskRowVi,
      ['Secret Cert Emp One 14435', secretIssuer, secretCertNo, secretDiscTitle, secretHearingRef],
      'Case 1 staged VI task',
    );

    const pack = expectPack12(res);
    expect(pack.isGlobalPack).toBe(false);
    expect(pack.horizonDays).toBe(60);
    expect(pack.truncated).toBe(false);

    expect(pack.certificates.activeEmployeeCount).toBe(3);
    expect(pack.certificates.erasedExcludedCount).toBe(1);
    expect(pack.certificates.validSuppressed).toBe(false);
    expect(pack.certificates.validCount).toBe(4);
    expect(pack.certificates.expired).toEqual(SUPPRESSED_CELL);
    expect(pack.certificates.expiredMandatory).toEqual(SUPPRESSED_CELL);
    expect(pack.certificates.expiring30d).toEqual(SUPPRESSED_CELL);
    expect(pack.certificates.expiring60d).toEqual(SUPPRESSED_CELL);
    expect(pack.certificates.expiringWithinHorizon).toEqual(SUPPRESSED_CELL);
    expect(pack.certificates.missingEvidence).toEqual(SUPPRESSED_CELL);
    expect(pack.certificates.missingEvidenceMandatory).toEqual(SUPPRESSED_CELL);
    expect(pack.certificates.employeesWithoutValidCert).toEqual(SUPPRESSED_CELL);

    // safety_atld & training_course omitted (union {e1, e2} size 2); fire_pccc visible with nulled sub-cells.
    expect(pack.certificates.suppressedCategoryCount).toBe(2);
    expect(pack.certificates.categories).toEqual([
      {
        category: 'fire_pccc',
        suppressed: true,
        validCount: 2,
        expiredCount: null,
        expiringWithinHorizonCount: null,
        missingEvidenceCount: null,
      },
    ]);

    // Discipline: solo active employee suppresses active/dueNow/upcoming/missingHearing and byForm,
    // while expunged (k = 2 across e2, e3) remains visible.
    expect(pack.discipline.erasedExcludedCount).toBe(1);
    expect(pack.discipline.suppressed).toBe(true);
    expect(pack.discipline.active).toEqual(SUPPRESSED_CELL);
    expect(pack.discipline.expungementDueNow).toEqual(SUPPRESSED_CELL);
    expect(pack.discipline.expungementUpcoming).toEqual(SUPPRESSED_CELL);
    expect(pack.discipline.missingHearingMetadata).toEqual(SUPPRESSED_CELL);
    expect(pack.discipline.expunged).toEqual({
      suppressed: false,
      recordCount: 2,
      employeeCount: 2,
    });
    expect(pack.discipline.byForm).toEqual([]);
    expect(pack.discipline.suppressedFormCount).toBe(1);
    expect(res.summaryVi).toContain('ẩn (PDPL)');

    expect(res.draftTasks.find((t) => t.key === 'certificates.compliance_review')?.count).toBe(0);
    expect(res.draftTasks.find((t) => t.key === 'discipline.expungement_review')?.count).toBe(0);
    expect(res.draftTasks.find((t) => t.key === 'discipline.hearing_metadata_review')).toBeUndefined();

    // Zero DB side effects on certificate or discipline statuses.
    const certStatus = (
      await adminPool.query<{ status: string }>(
        `SELECT status FROM ludy_hr.employee_certificate WHERE org_id = $1 AND id = $2`,
        [orgId, certAtldId],
      )
    ).rows[0]!.status;
    expect(certStatus).toBe('valid');
    const discStatus = (
      await adminPool.query<{ status: string }>(
        `SELECT status FROM ludy_hr.employee_recognition_discipline WHERE org_id = $1 AND id = $2`,
        [orgId, discActiveId],
      )
    ).rows[0]!.status;
    expect(discStatus).toBe('active');
  }, 60_000);

  it('Case 2: enforces certificate binary complements, mandatory/non-mandatory complements, real hr_evidence file complement, 3-way union complement, and equal-window synchronization', async () => {
    const todayVn = vietnamToday(new Date());

    // 2a: valid - expired, valid - expiredMandatory, valid - expiringHorizon, and equal-window sync.
    const orgWin = await createCaseOrg('Inv Pack12 Cert Binary Win Org');
    const w1 = randomUUID();
    const w2 = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_employee (org_id, id, legal_entity_id, display_name, status, created_by)
       VALUES
         ($1, $2, $4, 'Win Emp 1 14435', 'active', $5),
         ($1, $3, $4, 'Win Emp 2 14435', 'active', $5)`,
      [orgWin.orgId, w1, w2, orgWin.entityId, orgWin.caseOwner],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.employee_certificate
         (org_id, id, legal_entity_id, employee_id, category, record_kind, completion_status, is_mandatory,
          title, issued_on, expires_on, status, created_by)
       VALUES
         ($1, $2, $5, $6, 'fire_pccc', 'certificate', 'completed', true, 'Soon 1', $8::date, $9::date, 'valid', $11),
         ($1, $3, $5, $7, 'fire_pccc', 'certificate', 'completed', true, 'Soon 2', $8::date, $9::date, 'valid', $11),
         ($1, $4, $5, $6, 'fire_pccc', 'certificate', 'completed', true, 'Expired w1', $8::date, $10::date, 'valid', $11)`,
      [
        orgWin.orgId,
        randomUUID(),
        randomUUID(),
        randomUUID(),
        orgWin.entityId,
        w1,
        w2,
        addDaysIso(todayVn, -400),
        addDaysIso(todayVn, 15),
        addDaysIso(todayVn, -5),
        orgWin.caseOwner,
      ],
    );
    const resWin = await rt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'certificates_and_discipline_compliance_pack', horizonDays: 30, language: 'en' },
      {
        actor: asUser(orgWin.caseOwner),
        orgId: orgWin.orgId,
        idempotencyKey: `inv-p12-c2a-${randomUUID().slice(0, 8)}`,
      },
    );
    const packWin = expectPack12(resWin);
    expect(packWin.certificates.validCount).toBe(3);
    expect(packWin.certificates.expired).toEqual(SUPPRESSED_CELL);
    expect(packWin.certificates.expiredMandatory).toEqual(SUPPRESSED_CELL);
    expect(packWin.certificates.expiringWithinHorizon).toEqual(SUPPRESSED_CELL);
    expect(packWin.certificates.expiring30d).toEqual(SUPPRESSED_CELL);
    expect(packWin.certificates.expiring60d).toEqual(SUPPRESSED_CELL);
    expect(
      packWin.certificates.categories.every(
        (c) => c.expiredCount === null && c.expiringWithinHorizonCount === null,
      ),
    ).toBe(true);

    // 2b: expired - expiredMandatory, valid - missingEvidence (real hr_evidence file), and valid - missingEvidenceMandatory.
    const orgEv = await createCaseOrg('Inv Pack12 Cert Evidence Comp Org');
    const m1 = randomUUID();
    const m2 = randomUUID();
    const evidenceSha = 'deadbeef'.repeat(8);
    const evidenceName = 'safety-cert-evidence-14435.pdf';
    const evidenceFileId = await seedEvidenceFile(
      orgEv.orgId,
      orgEv.entityId,
      orgEv.caseOwner,
      evidenceSha,
      evidenceName,
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_employee (org_id, id, legal_entity_id, display_name, status, created_by)
       VALUES
         ($1, $2, $4, 'Ev Emp 1 14435', 'active', $5),
         ($1, $3, $4, 'Ev Emp 2 14435', 'active', $5)`,
      [orgEv.orgId, m1, m2, orgEv.entityId, orgEv.caseOwner],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.employee_certificate
         (org_id, id, legal_entity_id, employee_id, category, record_kind, completion_status, is_mandatory,
          file_id, title, issued_on, expires_on, status, created_by)
       VALUES
         ($1, $2, $5, $6, 'safety_atld', 'certificate', 'completed', true, $8, 'Mand With File', $9::date, $10::date, 'valid', $11),
         ($1, $3, $5, $7, 'safety_atld', 'certificate', 'completed', true, NULL, 'Mand No File', $9::date, $10::date, 'valid', $11),
         ($1, $4, $5, $6, 'safety_atld', 'certificate', 'completed', false, NULL, 'NonMand No File', $9::date, $10::date, 'valid', $11)`,
      [
        orgEv.orgId,
        randomUUID(),
        randomUUID(),
        randomUUID(),
        orgEv.entityId,
        m1,
        m2,
        evidenceFileId,
        addDaysIso(todayVn, -400),
        addDaysIso(todayVn, -5),
        orgEv.caseOwner,
      ],
    );
    const resEv = await rt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'certificates_and_discipline_compliance_pack', horizonDays: 30, language: 'en' },
      {
        actor: asUser(orgEv.caseOwner),
        orgId: orgEv.orgId,
        idempotencyKey: `inv-p12-c2b-${randomUUID().slice(0, 8)}`,
      },
    );
    const packEv = expectPack12(resEv);
    expect(packEv.certificates.validCount).toBe(3);
    expect(packEv.certificates.expired).toEqual({
      suppressed: false,
      recordCount: 3,
      employeeCount: 2,
    });
    expect(packEv.certificates.expiredMandatory).toEqual(SUPPRESSED_CELL);
    expect(packEv.certificates.missingEvidence).toEqual(SUPPRESSED_CELL);
    expect(packEv.certificates.missingEvidenceMandatory).toEqual(SUPPRESSED_CELL);
    expect(
      packEv.certificates.categories.every((c) => c.missingEvidenceCount === null),
    ).toBe(true);
    assertNoSecrets(resEv, [evidenceSha, evidenceName, evidenceFileId], 'Case 2b evidence file');

    // 2c: missingEvidence stays visible while missingEvidenceMandatory is suppressed by 1 non-mandatory cert.
    const orgNm = await createCaseOrg('Inv Pack12 Missing NonMand Comp Org');
    const n1 = randomUUID();
    const n2 = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_employee (org_id, id, legal_entity_id, display_name, status, created_by)
       VALUES
         ($1, $2, $4, 'NonMand Emp 1', 'active', $5),
         ($1, $3, $4, 'NonMand Emp 2', 'active', $5)`,
      [orgNm.orgId, n1, n2, orgNm.entityId, orgNm.caseOwner],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.employee_certificate
         (org_id, id, legal_entity_id, employee_id, category, record_kind, completion_status, is_mandatory,
          title, issued_on, expires_on, status, created_by)
       VALUES
         ($1, $2, $5, $6, 'safety_atld', 'certificate', 'completed', true, 'Mand 1', $8::date, NULL, 'valid', $9),
         ($1, $3, $5, $7, 'safety_atld', 'certificate', 'completed', true, 'Mand 2', $8::date, NULL, 'valid', $9),
         ($1, $4, $5, $6, 'safety_atld', 'certificate', 'completed', false, 'Opt Missing File', $8::date, NULL, 'valid', $9)`,
      [
        orgNm.orgId,
        randomUUID(),
        randomUUID(),
        randomUUID(),
        orgNm.entityId,
        n1,
        n2,
        addDaysIso(todayVn, -100),
        orgNm.caseOwner,
      ],
    );
    const resNm = await rt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'certificates_and_discipline_compliance_pack', horizonDays: 30, language: 'en' },
      {
        actor: asUser(orgNm.caseOwner),
        orgId: orgNm.orgId,
        idempotencyKey: `inv-p12-c2c-${randomUUID().slice(0, 8)}`,
      },
    );
    const packNm = expectPack12(resNm);
    expect(packNm.certificates.missingEvidence).toEqual({
      suppressed: false,
      recordCount: 3,
      employeeCount: 2,
    });
    expect(packNm.certificates.missingEvidenceMandatory).toEqual(SUPPRESSED_CELL);

    // 2d: 3-way union complement (valid - expired - expiringHorizon leaves only p1).
    const org3w = await createCaseOrg('Inv Pack12 Cert 3Way Union Org');
    const p1 = randomUUID();
    const p2 = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_employee (org_id, id, legal_entity_id, display_name, status, created_by)
       VALUES
         ($1, $2, $4, '3Way Emp 1', 'active', $5),
         ($1, $3, $4, '3Way Emp 2', 'active', $5)`,
      [org3w.orgId, p1, p2, org3w.entityId, org3w.caseOwner],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.employee_certificate
         (org_id, id, legal_entity_id, employee_id, category, record_kind, completion_status, is_mandatory,
          title, issued_on, expires_on, status, created_by)
       VALUES
         ($1, $2, $7, $8, 'ehs_safety', 'certificate', 'completed', true, 'Exp 1', $10::date, $11::date, 'valid', $14),
         ($1, $3, $7, $9, 'ehs_safety', 'certificate', 'completed', true, 'Exp 2', $10::date, $11::date, 'valid', $14),
         ($1, $4, $7, $8, 'ehs_safety', 'certificate', 'completed', true, 'Soon 1', $10::date, $12::date, 'valid', $14),
         ($1, $5, $7, $9, 'ehs_safety', 'certificate', 'completed', true, 'Soon 2', $10::date, $12::date, 'valid', $14),
         ($1, $6, $7, $8, 'ehs_safety', 'certificate', 'completed', true, 'Far p1 only', $10::date, $13::date, 'valid', $14)`,
      [
        org3w.orgId,
        randomUUID(),
        randomUUID(),
        randomUUID(),
        randomUUID(),
        randomUUID(),
        org3w.entityId,
        p1,
        p2,
        addDaysIso(todayVn, -400),
        addDaysIso(todayVn, -5),
        addDaysIso(todayVn, 15),
        addDaysIso(todayVn, 120),
        org3w.caseOwner,
      ],
    );
    const res3w = await rt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'certificates_and_discipline_compliance_pack', horizonDays: 30, language: 'en' },
      {
        actor: asUser(org3w.caseOwner),
        orgId: org3w.orgId,
        idempotencyKey: `inv-p12-c2d-${randomUUID().slice(0, 8)}`,
      },
    );
    const pack3w = expectPack12(res3w);
    expect(pack3w.certificates.validCount).toBe(5);
    expect(pack3w.certificates.expired).toEqual({
      suppressed: false,
      recordCount: 2,
      employeeCount: 2,
    });
    expect(pack3w.certificates.expiring30d).toEqual(SUPPRESSED_CELL);
    expect(pack3w.certificates.expiring60d).toEqual(SUPPRESSED_CELL);
    expect(pack3w.certificates.expiringWithinHorizon).toEqual(SUPPRESSED_CELL);
    expect(pack3w.certificates.categories[0]?.expiredCount).toBe(2);
    expect(pack3w.certificates.categories[0]?.expiringWithinHorizonCount).toBeNull();

    // 2e: Isolate valid - expired binary complement with k = 2 expired employees (not direct solo).
    // x1 and x2 both hold expired mandatory certs; only x1 also holds a non-expired cert (+120d).
    const orgExpComp = await createCaseOrg('Inv Pack12 Cert Expired Comp Org');
    const x1 = randomUUID();
    const x2 = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_employee (org_id, id, legal_entity_id, display_name, status, created_by)
       VALUES
         ($1, $2, $4, 'ExpComp Emp 1', 'active', $5),
         ($1, $3, $4, 'ExpComp Emp 2', 'active', $5)`,
      [orgExpComp.orgId, x1, x2, orgExpComp.entityId, orgExpComp.caseOwner],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.employee_certificate
         (org_id, id, legal_entity_id, employee_id, category, record_kind, completion_status, is_mandatory,
          title, issued_on, expires_on, status, created_by)
       VALUES
         ($1, $2, $5, $6, 'safety_atld', 'certificate', 'completed', true, 'ExpComp 1', $8::date, $9::date, 'valid', $11),
         ($1, $3, $5, $7, 'safety_atld', 'certificate', 'completed', true, 'ExpComp 2', $8::date, $9::date, 'valid', $11),
         ($1, $4, $5, $6, 'safety_atld', 'certificate', 'completed', true, 'NonExp x1 only', $8::date, $10::date, 'valid', $11)`,
      [
        orgExpComp.orgId,
        randomUUID(),
        randomUUID(),
        randomUUID(),
        orgExpComp.entityId,
        x1,
        x2,
        addDaysIso(todayVn, -400),
        addDaysIso(todayVn, -5),
        addDaysIso(todayVn, 120),
        orgExpComp.caseOwner,
      ],
    );
    const resExpComp = await rt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'certificates_and_discipline_compliance_pack', horizonDays: 30, language: 'en' },
      {
        actor: asUser(orgExpComp.caseOwner),
        orgId: orgExpComp.orgId,
        idempotencyKey: `inv-p12-c2e-${randomUUID().slice(0, 8)}`,
      },
    );
    const packExpComp = expectPack12(resExpComp);
    expect(packExpComp.certificates.validCount).toBe(3);
    expect(packExpComp.certificates.expired).toEqual(SUPPRESSED_CELL);
    expect(packExpComp.certificates.expiredMandatory).toEqual(SUPPRESSED_CELL);
    expect(
      packExpComp.certificates.categories.every((c) => c.expiredCount === null),
    ).toBe(true);
  }, 60_000);

  it('Case 3: suppresses nested expiring window on outer.employeeCount - inner.employeeCount === 1, single-contributor delta, and hidden-employee union across categories[] and byForm[]', async () => {
    const todayVn = vietnamToday(new Date());

    // 3a: A,B in 30d + A,C in 31-60d (deltaEmployees = {A,C}, size 2) yet 60d empCount (3) - 30d empCount (2) === 1.
    const orgDiff = await createCaseOrg('Inv Pack12 Window EmpDiff Org');
    const edA = randomUUID();
    const edB = randomUUID();
    const edC = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_employee (org_id, id, legal_entity_id, display_name, status, created_by)
       VALUES
         ($1, $2, $5, 'EmpDiff A', 'active', $6),
         ($1, $3, $5, 'EmpDiff B', 'active', $6),
         ($1, $4, $5, 'EmpDiff C', 'active', $6)`,
      [orgDiff.orgId, edA, edB, edC, orgDiff.entityId, orgDiff.caseOwner],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.employee_certificate
         (org_id, id, legal_entity_id, employee_id, category, record_kind, completion_status, is_mandatory,
          title, issued_on, expires_on, status, created_by)
       VALUES
         ($1, $2, $6, $7, 'fire_pccc', 'certificate', 'completed', true, '30d A', $10::date, $11::date, 'valid', $13),
         ($1, $3, $6, $8, 'fire_pccc', 'certificate', 'completed', true, '30d B', $10::date, $11::date, 'valid', $13),
         ($1, $4, $6, $7, 'fire_pccc', 'certificate', 'completed', true, '45d A', $10::date, $12::date, 'valid', $13),
         ($1, $5, $6, $9, 'fire_pccc', 'certificate', 'completed', true, '45d C', $10::date, $12::date, 'valid', $13)`,
      [
        orgDiff.orgId,
        randomUUID(),
        randomUUID(),
        randomUUID(),
        randomUUID(),
        orgDiff.entityId,
        edA,
        edB,
        edC,
        addDaysIso(todayVn, -200),
        addDaysIso(todayVn, 15),
        addDaysIso(todayVn, 45),
        orgDiff.caseOwner,
      ],
    );
    const resDiff = await rt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'certificates_and_discipline_compliance_pack', horizonDays: 60, language: 'en' },
      {
        actor: asUser(orgDiff.caseOwner),
        orgId: orgDiff.orgId,
        idempotencyKey: `inv-p12-c3a-${randomUUID().slice(0, 8)}`,
      },
    );
    const packDiff = expectPack12(resDiff);
    expect(packDiff.certificates.expiring30d).toEqual({
      suppressed: false,
      recordCount: 2,
      employeeCount: 2,
    });
    expect(packDiff.certificates.expiring60d).toEqual(SUPPRESSED_CELL);
    expect(packDiff.certificates.expiringWithinHorizon).toEqual(SUPPRESSED_CELL);
    expect(
      packDiff.certificates.categories.every((c) => c.expiringWithinHorizonCount === null),
    ).toBe(true);

    // 3b: Multi-cert delta contributor (same 2 employees in 30d & 60d, 1 extra +45d cert for d1 only).
    // Seed no-expiry certs for BOTH d1 and d2 so valid \ expiring30d and valid \ expiring60d both have
    // size 2, keeping expiring30d visible and isolating the nested-window delta rule on 60d.
    const orgDelta = await createCaseOrg('Inv Pack12 Window Delta Org');
    const d1 = randomUUID();
    const d2 = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_employee (org_id, id, legal_entity_id, display_name, status, created_by)
       VALUES
         ($1, $2, $4, 'Delta Emp 1', 'active', $5),
         ($1, $3, $4, 'Delta Emp 2', 'active', $5)`,
      [orgDelta.orgId, d1, d2, orgDelta.entityId, orgDelta.caseOwner],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.employee_certificate
         (org_id, id, legal_entity_id, employee_id, category, record_kind, completion_status, is_mandatory,
          title, issued_on, expires_on, status, created_by)
       VALUES
         ($1, $2, $7, $8, 'ehs_safety', 'certificate', 'completed', true, '30d d1', $10::date, $11::date, 'valid', $13),
         ($1, $3, $7, $9, 'ehs_safety', 'certificate', 'completed', true, '30d d2', $10::date, $11::date, 'valid', $13),
         ($1, $4, $7, $8, 'ehs_safety', 'certificate', 'completed', true, '45d d1 only', $10::date, $12::date, 'valid', $13),
         ($1, $5, $7, $8, 'ehs_safety', 'certificate', 'completed', true, 'NoExp d1', $10::date, NULL, 'valid', $13),
         ($1, $6, $7, $9, 'ehs_safety', 'certificate', 'completed', true, 'NoExp d2', $10::date, NULL, 'valid', $13)`,
      [
        orgDelta.orgId,
        randomUUID(),
        randomUUID(),
        randomUUID(),
        randomUUID(),
        randomUUID(),
        orgDelta.entityId,
        d1,
        d2,
        addDaysIso(todayVn, -200),
        addDaysIso(todayVn, 15),
        addDaysIso(todayVn, 45),
        orgDelta.caseOwner,
      ],
    );
    const resDelta = await rt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'certificates_and_discipline_compliance_pack', horizonDays: 60, language: 'en' },
      {
        actor: asUser(orgDelta.caseOwner),
        orgId: orgDelta.orgId,
        idempotencyKey: `inv-p12-c3b-${randomUUID().slice(0, 8)}`,
      },
    );
    const packDelta = expectPack12(resDelta);
    expect(packDelta.certificates.validCount).toBe(5);
    expect(packDelta.certificates.expiring30d).toEqual({
      suppressed: false,
      recordCount: 2,
      employeeCount: 2,
    });
    expect(packDelta.certificates.expiring60d).toEqual(SUPPRESSED_CELL);
    expect(packDelta.certificates.expiringWithinHorizon).toEqual(SUPPRESSED_CELL);
    expect(
      packDelta.certificates.categories.every((c) => c.expiringWithinHorizonCount === null),
    ).toBe(true);

    // 3c: Union of hidden employees across 2 suppressed categories and 2 suppressed discipline forms.
    const orgUnion = await createCaseOrg('Inv Pack12 Union Hidden Emp Org');
    const u1 = randomUUID();
    const u2 = randomUUID();
    const u3 = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_employee (org_id, id, legal_entity_id, display_name, status, created_by)
       VALUES
         ($1, $2, $5, 'Union Emp 1', 'active', $6),
         ($1, $3, $5, 'Union Emp 2', 'active', $6),
         ($1, $4, $5, 'Union Emp 3', 'active', $6)`,
      [orgUnion.orgId, u1, u2, u3, orgUnion.entityId, orgUnion.caseOwner],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.employee_certificate
         (org_id, id, legal_entity_id, employee_id, category, record_kind, completion_status, is_mandatory,
          title, issued_on, expires_on, status, created_by)
       VALUES
         ($1, $2, $6, $7, 'safety_atld', 'certificate', 'completed', true, 'Solo ATLD u1', $10::date, NULL, 'valid', $11),
         ($1, $3, $6, $7, 'food_hygiene', 'certificate', 'completed', true, 'Solo Food u1', $10::date, NULL, 'valid', $11),
         ($1, $4, $6, $8, 'fire_pccc', 'certificate', 'completed', true, 'Partner PCCC u2', $10::date, NULL, 'valid', $11),
         ($1, $5, $6, $9, 'fire_pccc', 'certificate', 'completed', true, 'Partner PCCC u3', $10::date, NULL, 'valid', $11)`,
      [
        orgUnion.orgId,
        randomUUID(),
        randomUUID(),
        randomUUID(),
        randomUUID(),
        orgUnion.entityId,
        u1,
        u2,
        u3,
        addDaysIso(todayVn, -100),
        orgUnion.caseOwner,
      ],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.employee_recognition_discipline
         (org_id, id, legal_entity_id, employee_id, entry_kind, discipline_form, title, issued_on,
          hearing_held_on, hearing_reference, expunged_after_on, status, recorded_by)
       VALUES
         ($1, $2, $6, $7, 'discipline', 'khien_trach', 'Solo KT u1', $10::date, $10::date, 'U1', NULL, 'active', $11),
         ($1, $3, $6, $7, 'discipline', 'cach_chuc', 'Solo CC u1', $10::date, $10::date, 'U2', NULL, 'active', $11),
         ($1, $4, $6, $8, 'discipline', 'keo_dai_nang_luong', 'Partner KDNL u2', $10::date, $10::date, 'U3', NULL, 'active', $11),
         ($1, $5, $6, $9, 'discipline', 'keo_dai_nang_luong', 'Partner KDNL u3', $10::date, $10::date, 'U4', NULL, 'active', $11)`,
      [
        orgUnion.orgId,
        randomUUID(),
        randomUUID(),
        randomUUID(),
        randomUUID(),
        orgUnion.entityId,
        u1,
        u2,
        u3,
        addDaysIso(todayVn, -120),
        orgUnion.caseOwner,
      ],
    );
    const resUnion = await rt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'certificates_and_discipline_compliance_pack', horizonDays: 30, language: 'en' },
      {
        actor: asUser(orgUnion.caseOwner),
        orgId: orgUnion.orgId,
        idempotencyKey: `inv-p12-c3c-${randomUUID().slice(0, 8)}`,
      },
    );
    const packUnion = expectPack12(resUnion);
    expect(packUnion.certificates.categories).toEqual([]);
    expect(packUnion.certificates.suppressedCategoryCount).toBe(3);
    expect(packUnion.discipline.byForm).toEqual([]);
    expect(packUnion.discipline.suppressedFormCount).toBe(3);
    expect(packUnion.discipline.expungementDueNow).toEqual(SUPPRESSED_CELL);
  }, 60_000);

  it('Case 4: enforces discipline missingHearingMetadata complement, 3-way union complement (active - dueNow - upcoming), active.employeeCount - subset.employeeCount === 1, and per-form complements', async () => {
    const todayVn = vietnamToday(new Date());

    // 4a: Discipline missingHearingMetadata complement-of-one + revoked discipline exclusion.
    const orgMh = await createCaseOrg('Inv Pack12 Disc Hearing Comp Org');
    const h1 = randomUUID();
    const h2 = randomUUID();
    const secretRevoke = 'Secret disc revoke 14435';
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_employee (org_id, id, legal_entity_id, display_name, status, created_by)
       VALUES
         ($1, $2, $4, 'Disc H1', 'active', $5),
         ($1, $3, $4, 'Disc H2', 'active', $5)`,
      [orgMh.orgId, h1, h2, orgMh.entityId, orgMh.caseOwner],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.employee_recognition_discipline
         (org_id, id, legal_entity_id, employee_id, entry_kind, discipline_form, title, issued_on,
          hearing_held_on, hearing_reference, expunged_after_on, revoked_at, revoked_by, revoke_reason, status, recorded_by)
       VALUES
         ($1, $2, $6, $7, 'discipline', 'khien_trach', 'Missing 1', $9::date, NULL, NULL, NULL, NULL, NULL, NULL, 'active', $10),
         ($1, $3, $6, $8, 'discipline', 'khien_trach', 'Missing 2', $9::date, NULL, NULL, NULL, NULL, NULL, NULL, 'active', $10),
         ($1, $4, $6, $7, 'discipline', 'khien_trach', 'Complete h1 only', $9::date, $9::date, 'REF-H1-ONLY', NULL, NULL, NULL, NULL, 'active', $10),
         ($1, $5, $6, $8, 'discipline', 'khien_trach', 'Revoked h2', $9::date, NULL, NULL, NULL, pg_catalog.now(), $10, $11, 'revoked', $10)`,
      [
        orgMh.orgId,
        randomUUID(),
        randomUUID(),
        randomUUID(),
        randomUUID(),
        orgMh.entityId,
        h1,
        h2,
        addDaysIso(todayVn, -120),
        orgMh.caseOwner,
        secretRevoke,
      ],
    );
    const resMh = await rt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'certificates_and_discipline_compliance_pack', horizonDays: 30, language: 'en' },
      {
        actor: asUser(orgMh.caseOwner),
        orgId: orgMh.orgId,
        idempotencyKey: `inv-p12-c4a-${randomUUID().slice(0, 8)}`,
      },
    );
    const packMh = expectPack12(resMh);
    expect(packMh.discipline.suppressed).toBe(false);
    expect(packMh.discipline.active).toEqual({
      suppressed: false,
      recordCount: 3,
      employeeCount: 2,
    });
    expect(packMh.discipline.missingHearingMetadata).toEqual(SUPPRESSED_CELL);
    expect(packMh.discipline.expunged.recordCount).toBe(0);
    expect(resMh.draftTasks.find((t) => t.key === 'discipline.hearing_metadata_review')?.count).toBe(0);
    assertNoSecrets(resMh, [secretRevoke, 'REF-H1-ONLY', 'Revoked h2'], 'Case 4a revoked discipline');

    // 4b: Discipline 3-way union complement (active - dueNow - upcoming leaves only c1).
    const orgDu = await createCaseOrg('Inv Pack12 Disc 3Way Union Org');
    const c1 = randomUUID();
    const c2 = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_employee (org_id, id, legal_entity_id, display_name, status, created_by)
       VALUES
         ($1, $2, $4, 'Disc U1', 'active', $5),
         ($1, $3, $4, 'Disc U2', 'active', $5)`,
      [orgDu.orgId, c1, c2, orgDu.entityId, orgDu.caseOwner],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.employee_recognition_discipline
         (org_id, id, legal_entity_id, employee_id, entry_kind, discipline_form, title, issued_on,
          hearing_held_on, hearing_reference, expunged_after_on, status, recorded_by)
       VALUES
         ($1, $2, $7, $8, 'discipline', 'khien_trach', 'Due 1', $10::date, $10::date, 'H1', $11::date, 'active', $14),
         ($1, $3, $7, $9, 'discipline', 'khien_trach', 'Due 2', $10::date, $10::date, 'H2', $11::date, 'active', $14),
         ($1, $4, $7, $8, 'discipline', 'khien_trach', 'Up 1', $10::date, $10::date, 'H3', $12::date, 'active', $14),
         ($1, $5, $7, $9, 'discipline', 'khien_trach', 'Up 2', $10::date, $10::date, 'H4', $12::date, 'active', $14),
         ($1, $6, $7, $8, 'discipline', 'khien_trach', 'Neither c1', $10::date, $10::date, 'H5', $13::date, 'active', $14)`,
      [
        orgDu.orgId,
        randomUUID(),
        randomUUID(),
        randomUUID(),
        randomUUID(),
        randomUUID(),
        orgDu.entityId,
        c1,
        c2,
        addDaysIso(todayVn, -120),
        addDaysIso(todayVn, -1),
        addDaysIso(todayVn, 15),
        addDaysIso(todayVn, 90),
        orgDu.caseOwner,
      ],
    );
    const resDu = await rt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'certificates_and_discipline_compliance_pack', horizonDays: 30, language: 'en' },
      {
        actor: asUser(orgDu.caseOwner),
        orgId: orgDu.orgId,
        idempotencyKey: `inv-p12-c4b-${randomUUID().slice(0, 8)}`,
      },
    );
    const packDu = expectPack12(resDu);
    expect(packDu.discipline.active.recordCount).toBe(5);
    expect(packDu.discipline.expungementDueNow).toEqual({
      suppressed: false,
      recordCount: 2,
      employeeCount: 2,
    });
    expect(packDu.discipline.expungementUpcoming).toEqual(SUPPRESSED_CELL);
    expect(
      packDu.discipline.byForm.every(
        (f) => f.expungementDueNowCount === 2 && f.expungementUpcomingCount === null,
      ),
    ).toBe(true);

    // 4c: active.employeeCount - subset.employeeCount === 1 (a1,a2 dueNow; a1,a3 upcoming; active=3).
    const orgDdiff = await createCaseOrg('Inv Pack12 Disc EmpDiff Org');
    const a1 = randomUUID();
    const a2 = randomUUID();
    const a3 = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_employee (org_id, id, legal_entity_id, display_name, status, created_by)
       VALUES
         ($1, $2, $5, 'Disc Diff 1', 'active', $6),
         ($1, $3, $5, 'Disc Diff 2', 'active', $6),
         ($1, $4, $5, 'Disc Diff 3', 'active', $6)`,
      [orgDdiff.orgId, a1, a2, a3, orgDdiff.entityId, orgDdiff.caseOwner],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.employee_recognition_discipline
         (org_id, id, legal_entity_id, employee_id, entry_kind, discipline_form, title, issued_on,
          hearing_held_on, hearing_reference, expunged_after_on, status, recorded_by)
       VALUES
         ($1, $2, $6, $7, 'discipline', 'khien_trach', 'Due a1', $10::date, $10::date, 'D1', $11::date, 'active', $13),
         ($1, $3, $6, $8, 'discipline', 'khien_trach', 'Due a2', $10::date, $10::date, 'D2', $11::date, 'active', $13),
         ($1, $4, $6, $7, 'discipline', 'khien_trach', 'Up a1', $10::date, $10::date, 'D3', $12::date, 'active', $13),
         ($1, $5, $6, $9, 'discipline', 'khien_trach', 'Up a3', $10::date, $10::date, 'D4', $12::date, 'active', $13)`,
      [
        orgDdiff.orgId,
        randomUUID(),
        randomUUID(),
        randomUUID(),
        randomUUID(),
        orgDdiff.entityId,
        a1,
        a2,
        a3,
        addDaysIso(todayVn, -120),
        addDaysIso(todayVn, -1),
        addDaysIso(todayVn, 15),
        orgDdiff.caseOwner,
      ],
    );
    const resDdiff = await rt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'certificates_and_discipline_compliance_pack', horizonDays: 30, language: 'en' },
      {
        actor: asUser(orgDdiff.caseOwner),
        orgId: orgDdiff.orgId,
        idempotencyKey: `inv-p12-c4c-${randomUUID().slice(0, 8)}`,
      },
    );
    const packDdiff = expectPack12(resDdiff);
    expect(packDdiff.discipline.active).toEqual({
      suppressed: false,
      recordCount: 4,
      employeeCount: 3,
    });
    expect(packDdiff.discipline.expungementDueNow).toEqual(SUPPRESSED_CELL);
    expect(packDdiff.discipline.expungementUpcoming).toEqual(SUPPRESSED_CELL);
    expect(
      packDdiff.discipline.byForm.every(
        (f) => f.expungementDueNowCount === null && f.expungementUpcomingCount === null,
      ),
    ).toBe(true);

    // 4d: Per-form complement-of-one keeps global expungementDueNow visible while nulling per-form counts.
    const orgForm = await createCaseOrg('Inv Pack12 Disc Form Comp Org');
    const f1 = randomUUID();
    const f2 = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_employee (org_id, id, legal_entity_id, display_name, status, created_by)
       VALUES
         ($1, $2, $4, 'Form Emp 1', 'active', $5),
         ($1, $3, $4, 'Form Emp 2', 'active', $5)`,
      [orgForm.orgId, f1, f2, orgForm.entityId, orgForm.caseOwner],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.employee_recognition_discipline
         (org_id, id, legal_entity_id, employee_id, entry_kind, discipline_form, title, issued_on,
          hearing_held_on, hearing_reference, expunged_after_on, status, recorded_by)
       VALUES
         ($1, $2, $8, $9, 'discipline', 'khien_trach', 'KT Due 1', $11::date, $11::date, 'R1', NULL, 'active', $14),
         ($1, $3, $8, $10, 'discipline', 'khien_trach', 'KT Due 2', $11::date, $11::date, 'R2', NULL, 'active', $14),
         ($1, $4, $8, $9, 'discipline', 'khien_trach', 'KT Not Due f1', $13::date, $13::date, 'R3', NULL, 'active', $14),
         ($1, $5, $8, $9, 'discipline', 'keo_dai_nang_luong', 'KDNL Due 1', $12::date, $12::date, 'R4', NULL, 'active', $14),
         ($1, $6, $8, $10, 'discipline', 'keo_dai_nang_luong', 'KDNL Due 2', $12::date, $12::date, 'R5', NULL, 'active', $14),
         ($1, $7, $8, $10, 'discipline', 'keo_dai_nang_luong', 'KDNL Not Due f2', $13::date, $13::date, 'R6', NULL, 'active', $14)`,
      [
        orgForm.orgId,
        randomUUID(),
        randomUUID(),
        randomUUID(),
        randomUUID(),
        randomUUID(),
        randomUUID(),
        orgForm.entityId,
        f1,
        f2,
        addDaysIso(todayVn, -120),
        addDaysIso(todayVn, -210),
        addDaysIso(todayVn, -10),
        orgForm.caseOwner,
      ],
    );
    const resForm = await rt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'certificates_and_discipline_compliance_pack', horizonDays: 30, language: 'en' },
      {
        actor: asUser(orgForm.caseOwner),
        orgId: orgForm.orgId,
        idempotencyKey: `inv-p12-c4d-${randomUUID().slice(0, 8)}`,
      },
    );
    const packForm = expectPack12(resForm);
    expect(packForm.discipline.suppressed).toBe(false);
    expect(packForm.discipline.expungementDueNow.suppressed).toBe(false);
    expect(packForm.discipline.byForm.every((f) => f.expungementDueNowCount === null)).toBe(true);
  }, 60_000);

  it('Case 5: preserves global-pack (US timezone) parity, optional training exclusion, expunged k >= 2 visibility, and generic zero-count EN task staging', async () => {
    const { orgId, entityId, caseOwner } = await createCaseOrg('Inv Pack12 Global US Org');
    await adminPool.query(
      `UPDATE ludy_kernel.tenant SET localization_pack = 'global', country_code = 'US', base_currency = 'USD' WHERE org_id = $1`,
      [orgId],
    );
    const todayUs = localDateInTimeZone(
      new Date(),
      resolveOrgTimezone({ localizationPack: 'global', countryCode: 'US' }),
    );
    const g1 = randomUUID();
    const g2 = randomUUID();
    const g3 = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_employee (org_id, id, legal_entity_id, display_name, status, created_by)
       VALUES
         ($1, $2, $5, 'Global Staff 1 14435', 'active', $6),
         ($1, $3, $5, 'Global Staff 2 14435', 'active', $6),
         ($1, $4, $5, 'Global Staff 3 14435', 'active', $6)`,
      [orgId, g1, g2, g3, entityId, caseOwner],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.employee_certificate
         (org_id, id, legal_entity_id, employee_id, category, record_kind, completion_status, is_mandatory,
          title, issued_on, expires_on, status, created_by)
       VALUES
         ($1, $2, $6, $7, 'ehs_safety', 'certificate', 'completed', true, 'Global EHS 1', $9::date, $10::date, 'valid', $12),
         ($1, $3, $6, $8, 'ehs_safety', 'certificate', 'completed', true, 'Global EHS 2', $9::date, $11::date, 'valid', $12),
         ($1, $4, $6, $7, 'data_privacy', 'training', 'completed', false, 'Privacy Training 1', $9::date, NULL, 'valid', $12),
         ($1, $5, $6, $8, 'data_privacy', 'training', 'completed', false, 'Privacy Training 2', $9::date, NULL, 'valid', $12)`,
      [
        orgId,
        randomUUID(),
        randomUUID(),
        randomUUID(),
        randomUUID(),
        entityId,
        g1,
        g2,
        addDaysIso(todayUs, -200),
        addDaysIso(todayUs, 10),
        addDaysIso(todayUs, 20),
        caseOwner,
      ],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.employee_recognition_discipline
         (org_id, id, legal_entity_id, employee_id, entry_kind, discipline_form, title, issued_on,
          hearing_held_on, hearing_reference, expunged_after_on, expunged_at, expunged_by, status, recorded_by)
       VALUES
         ($1, $2, $6, $7, 'discipline', 'khien_trach', 'Global Active 1', $9::date, $9::date, 'G-REF-1', NULL, NULL, NULL, 'active', $10),
         ($1, $3, $6, $8, 'discipline', 'khien_trach', 'Global Active 2', $9::date, $9::date, 'G-REF-2', NULL, NULL, NULL, 'active', $10),
         ($1, $4, $6, $7, 'discipline', 'khien_trach', 'Global Expunged 1', $9::date, $9::date, 'G-EXP-1', $9::date, pg_catalog.now(), $10, 'expunged', $10),
         ($1, $5, $6, $8, 'discipline', 'khien_trach', 'Global Expunged 2', $9::date, $9::date, 'G-EXP-2', $9::date, pg_catalog.now(), $10, 'expunged', $10)`,
      [
        orgId,
        randomUUID(),
        randomUUID(),
        randomUUID(),
        randomUUID(),
        entityId,
        g1,
        g2,
        addDaysIso(todayUs, -120),
        caseOwner,
      ],
    );

    const resGlobal = await rt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      {
        kind: 'certificates_and_discipline_compliance_pack',
        horizonDays: 30,
        stageTasks: true,
        language: 'en',
      },
      {
        actor: asUser(caseOwner),
        orgId,
        idempotencyKey: `inv-p12-c5-${randomUUID().slice(0, 8)}`,
      },
    );
    const pack = expectPack12(resGlobal);
    expect(pack.isGlobalPack).toBe(true);
    expect(pack.certificates.validCount).toBe(4);
    expect(pack.certificates.expiringWithinHorizon).toEqual({
      suppressed: false,
      recordCount: 2,
      employeeCount: 2,
    });
    expect(pack.certificates.expiring30d).toEqual({
      suppressed: false,
      recordCount: 2,
      employeeCount: 2,
    });
    expect(pack.certificates.missingEvidence).toEqual({
      suppressed: false,
      recordCount: 2,
      employeeCount: 2,
    });
    expect(pack.certificates.missingEvidenceMandatory).toEqual({
      suppressed: false,
      recordCount: 2,
      employeeCount: 2,
    });
    expect(pack.certificates.employeesWithoutValidCert).toEqual(SUPPRESSED_CELL);
    expect(pack.certificates.suppressedCategoryCount).toBe(0);
    expect(pack.certificates.categories).toEqual([
      {
        category: 'data_privacy',
        suppressed: false,
        validCount: 2,
        expiredCount: 0,
        expiringWithinHorizonCount: 0,
        missingEvidenceCount: 0,
      },
      {
        category: 'ehs_safety',
        suppressed: false,
        validCount: 2,
        expiredCount: 0,
        expiringWithinHorizonCount: 2,
        missingEvidenceCount: 2,
      },
    ]);
    expect(pack.discipline.active).toEqual({
      suppressed: false,
      recordCount: 2,
      employeeCount: 2,
    });
    expect(pack.discipline.expunged).toEqual({
      suppressed: false,
      recordCount: 2,
      employeeCount: 2,
    });
    expect(pack.discipline.expungementDueNow).toEqual({
      suppressed: false,
      recordCount: 2,
      employeeCount: 2,
    });
    expect(pack.discipline.missingHearingMetadata).toEqual({
      suppressed: false,
      recordCount: 0,
      employeeCount: 0,
    });
    expect(resGlobal.draftTasks.find((t) => t.key === 'certificates.compliance_review')?.count).toBe(0);
    expect(resGlobal.stagedTaskIds).toHaveLength(1);
    const taskRowEn = (
      await adminPool.query<{ title: string; description: string; assignee_position_id: string | null }>(
        `SELECT title, description, assignee_position_id FROM ludy_kernel.task WHERE org_id = $1 AND id = $2`,
        [orgId, resGlobal.stagedTaskIds[0]!],
      )
    ).rows[0]!;
    expect(taskRowEn.assignee_position_id).toBeNull();
    expect(taskRowEn.title).not.toMatch(/\d/);
    expect(taskRowEn.description).not.toMatch(/\d/);
    const globalSecrets = [
      'Global Staff 1 14435',
      'Global Staff 2 14435',
      'Global Staff 3 14435',
      'Global EHS',
      'Privacy Training',
      'Global Active',
      'Global Expunged',
      'G-REF-1',
      'G-REF-2',
      'G-EXP-1',
      'G-EXP-2',
    ];
    assertNoSecrets(taskRowEn, globalSecrets, 'Case 5 staged EN task');
    assertNoSecrets(resGlobal, globalSecrets, 'Case 5 global mode');
  }, 60_000);

  it('Case 6: denies member, viewer, cross-admin, NULL owner, company/member MCP, member_vy, cross-org entity, isolates same-org entities, and creates zero tasks when stageTasks is false', async () => {
    const { orgId } = await createOrg(rt, asUser(owner), 'Inv Pack12 RBAC Org');
    const { orgId: otherOrgId } = await createOrg(rt, asUser(otherOwner), 'Inv Pack12 Other Org');
    const entityA1 = (
      await adminPool.query<{ id: string }>(
        `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default = true LIMIT 1`,
        [orgId],
      )
    ).rows[0]!.id;
    const entityA2 = randomUUID();
    const otherEntityId = (
      await adminPool.query<{ id: string }>(
        `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default = true LIMIT 1`,
        [otherOrgId],
      )
    ).rows[0]!.id;

    const companyGrantId = randomUUID();
    const memberGrantId = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_kernel.legal_entity (org_id, id, name, is_default, created_by)
       VALUES ($1, $2, 'Inv Pack12 Branch 2', false, $3)`,
      [orgId, entityA2, owner],
    );
    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'admin'), ($1, $3, 'admin'), ($1, $4, 'member'), ($1, $5, 'viewer')`,
      [orgId, adminA, adminB, member, viewer],
    );
    await adminPool.query(
      `UPDATE ludy_kernel.tenant SET mcp_member_grants = true WHERE org_id = $1`,
      [orgId],
    );
    await adminPool.query(
      `INSERT INTO ludy_kernel.agent_grant (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind)
       VALUES ($1, $2, $3, $4, 'Vy MCP', 'client.example.com', ARRAY['ludy.read'], $5, now(), now() + interval '30 days', $3, 'company')`,
      [orgId, companyGrantId, owner, `client-${companyGrantId}`, `oauth-${companyGrantId}`],
    );
    await adminPool.query(
      `INSERT INTO ludy_kernel.agent_grant (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind, member_id)
       VALUES ($1, $2, $3, $4, 'Member MCP', 'client.example.com', ARRAY['ludy.read'], $5, now(), now() + interval '30 days', $3, 'member', $3)`,
      [orgId, memberGrantId, owner, `client-${memberGrantId}`, `oauth-${memberGrantId}`],
    );

    // Non-admin roles
    await expectRefused(
      rt.query(HR_VY_OPS_READINESS_QUERY, {}, { actor: asUser(member), orgId }),
      403,
    );
    await expectRefused(
      rt.execute(
        HR_VY_OPS_DISPATCH_COMMAND,
        { kind: 'certificates_and_discipline_compliance_pack', horizonDays: 30 },
        { actor: asUser(member), orgId, idempotencyKey: `inv-p12-mem-${randomUUID().slice(0, 8)}` },
      ),
      403,
    );
    await expectRefused(
      rt.execute(
        HR_VY_OPS_DISPATCH_COMMAND,
        { kind: 'certificates_and_discipline_compliance_pack', horizonDays: 30 },
        { actor: asUser(viewer), orgId, idempotencyKey: `inv-p12-vw-${randomUUID().slice(0, 8)}` },
      ),
      403,
    );

    // Cross-admin (403) and NULL owner (409) matching hr_operations_pulse semantics
    await expectRefused(
      rt.execute(
        HR_VY_OPS_DISPATCH_COMMAND,
        {
          kind: 'certificates_and_discipline_compliance_pack',
          horizonDays: 30,
          expectedOwnerUserId: adminA,
        },
        { actor: asUser(adminB), orgId, idempotencyKey: `inv-p12-xa-${randomUUID().slice(0, 8)}` },
      ),
      403,
      'FORBIDDEN',
    );
    await expectRefused(
      rt.execute(
        HR_VY_OPS_DISPATCH_COMMAND,
        {
          kind: 'certificates_and_discipline_compliance_pack',
          horizonDays: 30,
          expectedOwnerUserId: null,
        },
        { actor: asUser(adminA), orgId, idempotencyKey: `inv-p12-null-${randomUUID().slice(0, 8)}` },
      ),
      409,
      'ROUTINE_OWNER_INELIGIBLE',
    );

    // MCP sealed closed (company + member grants)
    await expectRefused(
      rt.query(HR_VY_OPS_READINESS_QUERY, {}, { actor: companyMcp(owner, companyGrantId), orgId }),
      403,
      'FORBIDDEN',
    );
    await expectRefused(
      rt.execute(
        HR_VY_OPS_DISPATCH_COMMAND,
        { kind: 'certificates_and_discipline_compliance_pack', horizonDays: 30 },
        {
          actor: companyMcp(owner, companyGrantId),
          orgId,
          idempotencyKey: `inv-p12-cmcp-${randomUUID().slice(0, 8)}`,
        },
      ),
      403,
      'FORBIDDEN',
    );
    await expectRefused(
      rt.execute(
        HR_VY_OPS_DISPATCH_COMMAND,
        { kind: 'certificates_and_discipline_compliance_pack', horizonDays: 30 },
        {
          actor: memberMcp(owner, memberGrantId),
          orgId,
          idempotencyKey: `inv-p12-mmcp-${randomUUID().slice(0, 8)}`,
        },
      ),
      403,
      'FORBIDDEN',
    );

    // Real member_vy sealed closed
    const started = await workerRt.execute<{ agentId: string; runId: string }>(
      'kernel.member_vy.run.start_daily',
      { userId: owner, feature: 'vy.routine_run', subjectId: randomUUID() },
      { actor: { type: 'system', component: 'vy.routines.worker' }, orgId },
    );
    const vyRt = memberVyRuntime(workerRt, orgId, {
      agentId: started.agentId,
      runId: started.runId,
    });
    await expectRefused(vyRt.query(HR_VY_OPS_READINESS_QUERY, {}), 403);
    await expectRefused(
      vyRt.execute(HR_VY_OPS_DISPATCH_COMMAND, {
        kind: 'certificates_and_discipline_compliance_pack',
        horizonDays: 30,
      }),
      403,
    );

    // Cross-org entity refused cleanly with 404
    await expectRefused(
      rt.execute(
        HR_VY_OPS_DISPATCH_COMMAND,
        {
          kind: 'certificates_and_discipline_compliance_pack',
          horizonDays: 30,
          legalEntityId: otherEntityId,
        },
        {
          actor: asUser(owner),
          orgId,
          idempotencyKey: `inv-p12-xorg-${randomUUID().slice(0, 8)}`,
        },
      ),
      404,
      'HR_LEGAL_ENTITY_NOT_FOUND',
    );

    // Same-org multi-entity isolation across certificates and discipline.
    const todayVn = vietnamToday(new Date());
    const eA1 = randomUUID();
    const eA2 = randomUUID();
    const secretA1Title = 'Entity A1 Cert Secret 14435';
    const secretA2Title = 'Entity A2 Cert Secret 14435';
    const secretA2Disc = 'Entity A2 Disc Secret 14435';
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_employee (org_id, id, legal_entity_id, display_name, status, created_by)
       VALUES
         ($1, $2, $4, 'Entity A1 Emp 14435', 'active', $6),
         ($1, $3, $5, 'Entity A2 Emp 14435', 'active', $6)`,
      [orgId, eA1, eA2, entityA1, entityA2, owner],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.employee_certificate
         (org_id, id, legal_entity_id, employee_id, category, record_kind, completion_status, is_mandatory,
          title, issued_on, expires_on, status, created_by)
       VALUES
         ($1, $2, $4, $6, 'safety_atld', 'certificate', 'completed', true, $8, $10::date, NULL, 'valid', $11),
         ($1, $3, $5, $7, 'fire_pccc', 'certificate', 'completed', true, $9, $10::date, $10::date, 'valid', $11)`,
      [
        orgId,
        randomUUID(),
        randomUUID(),
        entityA1,
        entityA2,
        eA1,
        eA2,
        secretA1Title,
        secretA2Title,
        addDaysIso(todayVn, -100),
        owner,
      ],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.employee_recognition_discipline
         (org_id, id, legal_entity_id, employee_id, entry_kind, discipline_form, title, issued_on,
          hearing_held_on, hearing_reference, expunged_after_on, status, recorded_by)
       VALUES
         ($1, $2, $3, $4, 'discipline', 'khien_trach', $5, $6::date, NULL, 'SECRET-A2-REF', NULL, 'active', $7)`,
      [orgId, randomUUID(), entityA2, eA2, secretA2Disc, addDaysIso(todayVn, -120), owner],
    );

    const taskCountBefore = (
      await adminPool.query<{ cnt: number }>(
        `SELECT COUNT(*)::int AS cnt FROM ludy_kernel.task WHERE org_id = $1`,
        [orgId],
      )
    ).rows[0]!.cnt;

    const resA1 = await rt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      {
        kind: 'certificates_and_discipline_compliance_pack',
        horizonDays: 30,
        legalEntityId: entityA1,
      },
      { actor: asUser(owner), orgId, idempotencyKey: `inv-p12-e1-${randomUUID().slice(0, 8)}` },
    );
    const packA1 = expectPack12(resA1);
    expect(resA1.legalEntityId).toBe(entityA1);
    expect(resA1.stagedTaskIds).toEqual([]);
    expect(packA1.certificates.activeEmployeeCount).toBe(1);
    expect(packA1.certificates.validSuppressed).toBe(true);
    expect(packA1.certificates.validCount).toBeNull();
    expect(packA1.discipline.suppressed).toBe(false);
    expect(packA1.discipline.active.recordCount).toBe(0);
    assertNoSecrets(
      resA1,
      ['Entity A2 Emp 14435', secretA1Title, secretA2Title, secretA2Disc, 'SECRET-A2-REF', eA1, eA2],
      'Case 6 entityA1 isolation',
    );

    const resA2 = await rt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      {
        kind: 'certificates_and_discipline_compliance_pack',
        horizonDays: 30,
        legalEntityId: entityA2,
      },
      { actor: asUser(owner), orgId, idempotencyKey: `inv-p12-e2-${randomUUID().slice(0, 8)}` },
    );
    const packA2 = expectPack12(resA2);
    expect(resA2.legalEntityId).toBe(entityA2);
    expect(resA2.stagedTaskIds).toEqual([]);
    expect(packA2.certificates.activeEmployeeCount).toBe(1);
    expect(packA2.certificates.validSuppressed).toBe(true);
    expect(packA2.certificates.validCount).toBeNull();
    expect(packA2.discipline.suppressed).toBe(true);
    expect(packA2.discipline.active).toEqual(SUPPRESSED_CELL);
    expect(packA2.discipline.byForm).toEqual([]);
    assertNoSecrets(
      resA2,
      ['Entity A1 Emp 14435', secretA1Title, secretA2Title, secretA2Disc, 'SECRET-A2-REF', eA1, eA2],
      'Case 6 entityA2 isolation',
    );

    const taskCountAfter = (
      await adminPool.query<{ cnt: number }>(
        `SELECT COUNT(*)::int AS cnt FROM ludy_kernel.task WHERE org_id = $1`,
        [orgId],
      )
    ).rows[0]!.cnt;
    expect(taskCountAfter).toBe(taskCountBefore);
  }, 60_000);
});
