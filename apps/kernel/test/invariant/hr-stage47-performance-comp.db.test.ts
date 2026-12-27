// SPDX-License-Identifier: AGPL-3.0-only
// Stage 47 S47-2 (#13211): Self-contained PostgreSQL 17 security invariant suite for
// the KPI/OKR performance-linked compensation engine.
// 1. RBAC: member and viewer are refused (403) on every hr.performance_comp.* endpoint.
// 2. Tenancy: another org reaches no cycle or review participant.
// 3. Appraisal gate: non-finalized review is refused by both the command and DB insert trigger.
// 4. Anti-self-proposal & R3 approval: non-sole-owner cannot propose compensation for self;
//    approving requires fresh MFA and blocks self-approval.
// 5. Cross-entity composite FK: linking a review_participant from entity A onto entity B fails
//    for both employee_lifecycle_change and kpi_commission_entry.
// 6. Immutability triggers: review_participant_id (both tables, including null-actor on
//    kpi_commission_entry) and non-redaction allowance_changes changes are blocked post-insert.
// 7. org_purge ordering: review_participant and review_cycle delete after referencing tables.
// Part of the invariant suite (docs/security/invariant-suite.md): imports only code under test and ./fixtures/.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { sql } from 'kysely';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createDb } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type {
  HrAppraisalCycleView,
  HrAppraisalListResult,
  HrJobPayChangeView,
  HrPerformanceCompProposeResult,
  HrWritten,
} from '@ludy/kernel-contract';
import {
  CredentialVault,
  Runtime,
  SUBJECT_WRAP_INFO,
  SubjectVault,
  parseVaultKey,
  type UserActor,
} from '@ludy/kernel-runtime';
import { hrCommands, hrQueries } from '@ludy/mod-hr';
import { createSessionStatusSource } from '../../src/sessions.ts';
import {
  createDbPool,
  createRawPool,
  dropTestDatabase,
  resolveDbIdentifiers,
  setActiveRolePasswords,
} from './fixtures/db-identifiers.ts';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';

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
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('Stage 47 S47-2 Performance Compensation Security Invariants (#13211)', () => {
  const dbName = `ludy_inv_hr47_2_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminPool: pg.Pool;
  let appPool: pg.Pool;
  let rt: Runtime;

  const asUser = (userId: string): UserActor => ({
    type: 'user',
    userId,
    aal: 'aal1',
    sessionId: randomUUID(),
  });
  const asMfa = (userId: string, ageSec = 0): UserActor => ({
    type: 'user',
    userId,
    aal: 'aal2',
    sessionId: randomUUID(),
    mfaAt: Math.floor(Date.now() / 1000) - ageSec,
  });

  beforeAll(async () => {
    const rootPool = createRawPool({ connectionString: ADMIN as string, max: 1 });
    await rootPool.query(`CREATE DATABASE ${dbName}`);
    await rootPool.end();

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    const adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    const dbIds = await resolveDbIdentifiers(adminUrl);
    await setActiveRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' }, dbIds);
    const appUrl = new URL(adminUrl);
    appUrl.username = dbIds.role('app');
    appUrl.password = 'test-app-pw';

    adminPool = createRawPool({ connectionString: adminUrl, max: 2 });
    appPool = createDbPool({ connectionString: appUrl.toString(), max: 4 }, dbIds);
    appPool.on('error', () => {});

    rt = new Runtime(createDb(appPool), {
      manifests: TEST_MANIFESTS,
      sessions: createSessionStatusSource('off'),
      subjectVault: new SubjectVault(
        new CredentialVault([parseVaultKey(randomBytes(32).toString('base64'))]).deriveKeys(SUBJECT_WRAP_INFO),
      ),
      readAuditKey: randomBytes(32),
      stepUp: 'required',
    }).register({
      commands: [...kernelCommands, ...hrCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...hrQueries],
    });
  }, 420_000);

  afterAll(async () => {
    await Promise.allSettled([adminPool?.end(), appPool?.end()]);
    if (ADMIN) await dropTestDatabase(ADMIN, dbName);
  });

  async function setupOrg(prefix: string) {
    const tag = `${prefix}-${randomUUID().slice(0, 8)}`;
    const db = createDb(appPool);
    const person = (role: string) =>
      upsertIdentity(db, {
        issuer: 'hr47-2-inv',
        subject: `${role}-${tag}`,
        email: `${role}-${tag}@hr47-2-inv.test`,
        name: `${role} S47 Inv`,
      });
    const owner = await person('owner');
    const admin = await person('admin');
    const staff = await person('staff');
    const viewer = await person('viewer');

    const { orgId } = await createOrg(rt, asUser(owner), `Org Inv ${tag}`);
    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'viewer')`,
      [orgId, admin, staff, viewer],
    );
    const legalEntityId = (
      await adminPool.query<{ id: string }>(
        `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 ORDER BY is_default DESC, id ASC LIMIT 1`,
        [orgId],
      )
    ).rows[0]!.id;

    const exec = <O>(userId: string, name: string, input: unknown = {}, actor = asMfa(userId)) =>
      rt.execute<O>(name, input, { actor, orgId, idempotencyKey: randomUUID() });
    const query = <O>(userId: string, name: string, input: unknown = {}, actor = asUser(userId)) =>
      rt.query<O>(name, input, { actor, orgId });

    const addEmployee = async (displayName: string, baseWage: string, userId?: string) => {
      const added = await exec<HrWritten>(owner, 'hr.payroll.employee.add', {
        legalEntityId,
        displayName,
        ...(userId ? { userId } : {}),
        employment: { effectiveFrom: '2026-01-01', contractType: 'indefinite', region: 'I', baseWage },
      });
      return added.employeeId as string;
    };

    const createReview = async (employeeId: string, finalize = true) => {
      const cycle = await exec<HrAppraisalCycleView>(owner, 'hr.appraisal.cycle.create', {
        legalEntityId,
        title: `Inv Cycle ${tag}`,
        periodLabel: '2026-H1',
        okrQuarter: '2026-Q2',
        startsOn: '2026-01-01',
        endsOn: '2026-06-30',
        employeeIds: [employeeId],
        openImmediately: true,
      });
      const list = await query<HrAppraisalListResult>(owner, 'hr.appraisal.list', {
        cycleId: cycle.id,
        limit: 10,
      });
      const participant = list.participants[0]!;
      await exec(owner, 'hr.appraisal.manager.submit', {
        participantId: participant.id,
        managerSummary: 'Delivered objectives.',
        managerRatingBand: 'exceeds',
      });
      if (finalize) {
        await exec(owner, 'hr.appraisal.finalize', {
          participantId: participant.id,
          finalRatingBand: 'exceeds',
          finalOutcome: 'commend',
        });
      }
      return { cycleId: cycle.id, participantId: participant.id };
    };

    return { orgId, legalEntityId, owner, admin, staff, viewer, exec, query, addEmployee, createReview };
  }

  it('enforces RBAC, tenancy isolation, anti-self-proposal, non-finalized gate, cross-entity FK, R3 MFA, immutability, and org_purge order', async () => {
    const o = await setupOrg('org-a');
    const orgB = await setupOrg('org-b');
    const empId = await o.addEmployee('Employee Guard S47', '15000000', o.staff);
    const adminEmpId = await o.addEmployee('Admin Subject S47', '16000000', o.admin);

    const { cycleId, participantId: unfinalizedRp } = await o.createReview(empId, false);
    const { participantId: finalizedRp } = await o.createReview(adminEmpId, true);

    // 1. RBAC: member and viewer refused on all performance_comp endpoints.
    for (const userId of [o.staff, o.viewer]) {
      await expect(
        o.query(userId, 'hr.performance_comp.cycle_workbench', { cycleId }),
      ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
      await expect(
        o.query(userId, 'hr.performance_comp.simulate', {
          reviewParticipantId: finalizedRp,
          effectiveOn: '2026-08-01',
          newBaseWage: '18000000',
        }),
      ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
      await expect(
        o.query(userId, 'hr.performance_comp.brief_read', {
          reviewParticipantId: finalizedRp,
          effectiveOn: '2026-08-01',
          newBaseWage: '18000000',
          checksOnly: true,
        }),
      ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
      await expect(
        o.exec(userId, 'hr.performance_comp.propose', {
          reviewParticipantId: finalizedRp,
          effectiveOn: '2026-08-01',
          newBaseWage: '18000000',
        }),
      ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    }

    // 2. Tenancy: Org B reaches neither Org A's cycle nor review participant.
    await expect(
      orgB.query(orgB.owner, 'hr.performance_comp.cycle_workbench', { cycleId }),
    ).rejects.toMatchObject({ status: 404 });
    await expect(
      orgB.query(orgB.owner, 'hr.performance_comp.simulate', {
        reviewParticipantId: finalizedRp,
        effectiveOn: '2026-08-01',
        newBaseWage: '18000000',
      }),
    ).rejects.toMatchObject({ status: 404 });
    await expect(
      orgB.exec(orgB.owner, 'hr.performance_comp.propose', {
        reviewParticipantId: finalizedRp,
        effectiveOn: '2026-08-01',
        newBaseWage: '18000000',
      }),
    ).rejects.toMatchObject({ status: 404 });

    // 3. Non-finalized appraisal blocked by command and DB trigger.
    await expect(
      o.exec(o.owner, 'hr.performance_comp.propose', {
        reviewParticipantId: unfinalizedRp,
        effectiveOn: '2026-08-01',
        newBaseWage: '17000000',
      }),
    ).rejects.toMatchObject({ code: 'HR_PERF_COMP_REVIEW_NOT_FINALIZED', status: 409 });

    await expect(
      createDb(adminPool)
        .transaction()
        .execute(async (trx) => {
          await sql`SELECT ludy_kernel.ctx_write(jsonb_build_object(
            'v', 1, 'org', ${o.orgId}::uuid, 'actor', 'user', 'user', ${o.owner}::uuid,
            'role', 'owner', 'le_scope', jsonb_build_array('*'), 'flags', '[]'::jsonb
          ))`.execute(trx);
          await sql`SET LOCAL ROLE ludy_tenant`.execute(trx);
          await sql`
            INSERT INTO ludy_hr.employee_lifecycle_change (
              org_id, legal_entity_id, employee_id, change_kind, effective_on,
              status, currency, review_participant_id, created_by
            ) VALUES (
              ${o.orgId}::uuid, ${o.legalEntityId}::uuid, ${empId}::uuid, 'raise', '2026-08-01',
              'pending_approval', 'VND', ${unfinalizedRp}::uuid, ${o.owner}::uuid
            )
          `.execute(trx);
        }),
    ).rejects.toThrow(/HR_LIFECYCLE_CHANGE_REVIEW_INVALID/);

    // 4. Self-proposal blocked when org has more than one owner/admin.
    await expect(
      o.exec(o.admin, 'hr.performance_comp.propose', {
        reviewParticipantId: finalizedRp,
        effectiveOn: '2026-08-01',
        newBaseWage: '18000000',
      }),
    ).rejects.toMatchObject({ code: 'HR_SELF_APPROVAL_BLOCKED', status: 403 });

    // 5. Cross-entity composite FK blocks linking review_participant from entity A onto entity B.
    const otherLe = (
      await adminPool.query<{ id: string }>(
        `INSERT INTO ludy_kernel.legal_entity (org_id, name, is_default, created_by)
         VALUES ($1, 'Entity B S47 Inv', false, $2) RETURNING id`,
        [o.orgId, o.owner],
      )
    ).rows[0]!.id;
    const empB = await o.exec<HrWritten>(o.owner, 'hr.payroll.employee.add', {
      legalEntityId: otherLe,
      displayName: 'Entity B Staff Inv',
      employment: { effectiveFrom: '2026-01-01', contractType: 'indefinite', region: 'I', baseWage: '15000000' },
    });
    await expect(
      adminPool.query(
        `INSERT INTO ludy_hr.employee_lifecycle_change (
           org_id, legal_entity_id, employee_id, change_kind, effective_on,
           status, currency, review_participant_id
         ) VALUES ($1, $2, $3, 'raise', '2026-08-01', 'pending_approval', 'VND', $4)`,
        [o.orgId, otherLe, empB.employeeId, finalizedRp],
      ),
    ).rejects.toThrow(/employee_lifecycle_change_review_participant_fk/);
    await expect(
      adminPool.query(
        `INSERT INTO ludy_hr.kpi_commission_entry (
           org_id, legal_entity_id, employee_id, period_month, kind, amount, status, review_participant_id
         ) VALUES ($1, $2, $3, '2026-08', 'kpi_bonus', 1000000, 'draft', $4)`,
        [o.orgId, otherLe, empB.employeeId, finalizedRp],
      ),
    ).rejects.toThrow(/kpi_commission_entry_review_participant_fk/);

    // 6. Propose valid raise + allowance + bonus; enforce R3 fresh MFA and anti-self-approval.
    const proposal = await o.exec<HrPerformanceCompProposeResult>(o.owner, 'hr.performance_comp.propose', {
      reviewParticipantId: finalizedRp,
      changeKind: 'raise',
      effectiveOn: '2026-08-01',
      newBaseWage: '18500000',
      allowanceChanges: [
        {
          op: 'upsert',
          code: 'phone',
          label: 'Phone stipend',
          amount: '500000',
          taxExemptAmount: '500000',
          namedInContract: true,
          calcBasis: 'flat_monthly',
          effectiveFrom: '2026-08-01',
        },
      ],
      kpiBonusAmount: '2000000',
      bonusPeriodMonth: '2026-08',
    });
    const changeId = proposal.change!.id;
    const bonusId = proposal.bonusEntry!.id;

    await expect(
      o.exec<HrJobPayChangeView>(o.admin, 'hr.job_pay_change.approve', { changeId }, asUser(o.admin)),
    ).rejects.toMatchObject({ code: 'STEP_UP_REQUIRED', status: 403 });
    await expect(
      o.exec<HrJobPayChangeView>(o.owner, 'hr.job_pay_change.approve', { changeId }, asMfa(o.owner)),
    ).rejects.toMatchObject({ code: 'HR_SELF_APPROVAL_BLOCKED', status: 403 });
    await expect(
      o.exec<HrJobPayChangeView>(o.admin, 'hr.job_pay_change.approve', { changeId }, asMfa(o.admin)),
    ).rejects.toMatchObject({ code: 'HR_SELF_APPROVAL_BLOCKED', status: 403 });

    // 7. Immutability triggers block tampering with review_participant_id and allowance_changes.
    await expect(
      adminPool.query(
        `UPDATE ludy_hr.employee_lifecycle_change SET review_participant_id = NULL WHERE org_id = $1 AND id = $2`,
        [o.orgId, changeId],
      ),
    ).rejects.toThrow(/HR_LIFECYCLE_CHANGE_IMMUTABLE_COLUMN/);
    await expect(
      adminPool.query(
        `UPDATE ludy_hr.employee_lifecycle_change
            SET allowance_changes = '[{"op":"upsert","code":"phone","label":"Tampered","amount":"9999999"}]'::jsonb
          WHERE org_id = $1 AND id = $2`,
        [o.orgId, changeId],
      ),
    ).rejects.toThrow(/HR_LIFECYCLE_CHANGE_IMMUTABLE_COLUMN/);
    await expect(
      adminPool.query(
        `UPDATE ludy_hr.kpi_commission_entry SET review_participant_id = NULL WHERE org_id = $1 AND id = $2`,
        [o.orgId, bonusId],
      ),
    ).rejects.toThrow(/HR_KPI_COMMISSION_IMMUTABLE_COLUMN/);

    // 8. org_purge deletes review_participant and review_cycle after referencing tables.
    const fnDef = (
      await adminPool.query<{ def: string }>(
        `SELECT pg_get_functiondef('ludy_kernel.org_purge(integer)'::regprocedure) AS def`,
      )
    ).rows[0]!.def;
    const idxKpi = fnDef.indexOf('DELETE FROM ludy_hr.kpi_commission_entry');
    const idxElc = fnDef.indexOf('DELETE FROM ludy_hr.employee_lifecycle_change');
    const idxRp = fnDef.indexOf('DELETE FROM ludy_hr.review_participant');
    const idxRc = fnDef.indexOf('DELETE FROM ludy_hr.review_cycle');
    expect(idxKpi).toBeGreaterThan(0);
    expect(idxElc).toBeGreaterThan(0);
    expect(idxRp).toBeGreaterThan(idxKpi);
    expect(idxRp).toBeGreaterThan(idxElc);
    expect(idxRc).toBeGreaterThan(idxRp);

    // 9. recurring_allowance overlap guard runs AFTER RLS WITH CHECK (no cross-tenant/cross-role 23505 oracle).
    await o.exec(o.owner, 'hr.payroll.allowance.create', {
      employeeId: empId,
      code: 'phone',
      label: 'Org A Phone',
      amount: '400000',
      taxExemptAmount: '400000',
      namedInContract: true,
      calcBasis: 'flat_monthly',
      effectiveFrom: '2026-08-01',
    });

    const attemptOverlappingInsert = (ctxOrgId: string, ctxUserId: string, ctxRole: string) =>
      createDb(adminPool)
        .transaction()
        .execute(async (trx) => {
          await sql`SELECT ludy_kernel.ctx_write(jsonb_build_object(
            'v', 1, 'org', ${ctxOrgId}::uuid, 'actor', 'user', 'user', ${ctxUserId}::uuid,
            'role', ${ctxRole}::text, 'le_scope', jsonb_build_array('*'), 'flags', '[]'::jsonb
          ))`.execute(trx);
          await sql`SET LOCAL ROLE ludy_tenant`.execute(trx);
          await sql`
            INSERT INTO ludy_hr.recurring_allowance (
              org_id, legal_entity_id, employee_id, code, label, amount,
              tax_exempt_amount, named_in_contract, active, effective_from, created_by
            ) VALUES (
              ${o.orgId}::uuid, ${o.legalEntityId}::uuid, ${empId}::uuid, 'phone', 'Probe', 100000,
              0, true, true, '2026-08-01', ${ctxUserId}::uuid
            )
          `.execute(trx);
        });

    await expect(attemptOverlappingInsert(orgB.orgId, orgB.owner, 'owner')).rejects.toMatchObject({
      code: '42501',
    });
    await expect(attemptOverlappingInsert(o.orgId, o.staff, 'member')).rejects.toMatchObject({
      code: '42501',
    });
  }, 180_000);
});
