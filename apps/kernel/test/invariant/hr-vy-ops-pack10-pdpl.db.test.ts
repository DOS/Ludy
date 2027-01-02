// SPDX-License-Identifier: AGPL-3.0-only
// Self-contained PostgreSQL 17 security, RBAC, and PDPL invariant suite for Vy-to-HR Pack #10
// (`contractors_and_recruiting_pipeline_pack`, #14300 / PR #14305, #14339 / PR #14366):
// - Direct k-anonymity (k >= 2) and complementary suppression on unpaid contractor payout totals
//   (`gross`, `pit`, `net`), including per-column single-contributor suppression and total-driven
//   cascading suppression across buckets.
// - Cross-year unpaid payout isolation (2025/2027 rows excluded from 2026 pack totals, warnings,
//   currency counts, truncation, and suppression thresholds).
// - Recruiting pipeline funnel/SLA counts and `timeToHire` `sampleSize = 1` suppression
//   (including `erased_at IS NULL` protecting `timeToHire.sampleSize`).
// - `openSealed: false` guaranteed by constructing Runtime without a SubjectVault while seeding
//   non-null sealed contractor fields (`national_id_sealed`, `tax_code_sealed`, `bank_account_sealed`).
// - Strict zero-PII boundary: zero contractor/candidate names, notes, emails, phones, CCCDs,
//   sealed tokens, opening/offer titles, UUIDs, or individual/suppressed amounts.
// - RBAC and tenancy matching `hr_operations_pulse` semantics: member, viewer, cross-admin
//   `expectedOwnerUserId`, NULL `expectedOwnerUserId`, real company/member MCP grants, real
//   `member_vy` agent context, cross-org `legalEntityId`, and same-org multi-entity isolation.
// - Optional `stageTasks: true` creates strictly one generic zero-count admin-only reminder.
// - Global pack mode (`localization_pack = 'global'`) skips `05-2` and zeroes `08/CK-TNCN` counts.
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

const MONTH = '2026-10';
const TAX_YEAR = 2026;

type Pack10 = Extract<
  HrVyOpsDispatchResult['pack'],
  { kind: 'contractors_and_recruiting_pipeline_pack' }
>;

function addDaysIso(baseIso: string, delta: number): string {
  const [y, m, d] = baseIso.split('-').map(Number);
  return new Date(Date.UTC(y!, m! - 1, d! + delta)).toISOString().slice(0, 10);
}

suite('invariant: Vy-to-HR Pack #10 PDPL suppression and RBAC (#14388)', () => {
  const dbName = `ludy_inv_hr_vy_p10_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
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

  function expectPack10(res: HrVyOpsDispatchResult): Pack10 {
    expect(res.pack.kind).toBe('contractors_and_recruiting_pipeline_pack');
    if (res.pack.kind !== 'contractors_and_recruiting_pipeline_pack') {
      throw new Error(`Expected contractors_and_recruiting_pipeline_pack, got ${res.pack.kind}`);
    }
    return res.pack;
  }

  function assertNoSecrets(payload: unknown, secrets: readonly string[], label: string): void {
    const serialized = JSON.stringify(payload);
    for (const secret of secrets) {
      expect(serialized, `${label} leaked forbidden value: ${secret}`).not.toContain(secret);
    }
  }

  async function createCaseOrg(name: string): Promise<{ orgId: string; entityId: string; caseOwner: string }> {
    const db = createDb(appPool);
    const caseOwner = await upsertIdentity(db, {
      issuer: 'inv-hr-vy-pack10-14388',
      subject: `case-owner-${randomUUID()}`,
      email: `case-owner-${randomUUID().slice(0, 8)}@inv-pack10.test`,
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
    await setActiveRolePasswords(adminUrl, { ludy_app: 'inv-app-pw', ludy_worker: 'inv-worker-pw' }, ids);

    const appUrl = new URL(adminUrl);
    appUrl.username = ids.roleName('ludy_app');
    appUrl.password = 'inv-app-pw';

    const workerUrl = new URL(adminUrl);
    workerUrl.username = ids.roleName('ludy_worker');
    workerUrl.password = 'inv-worker-pw';

    adminPool = createRawPool({ connectionString: adminUrl, max: 4 }, ids);
    appPool = createDbPool({ connectionString: appUrl.toString(), max: 6 }, ids);
    workerPool = createDbPool({ connectionString: workerUrl.toString(), max: 4 }, ids);

    // Deliberately construct runtimes WITHOUT a SubjectVault: if loadQtt052Document were ever
    // called with openSealed !== false on non-erased sealed contractor fields, ctx.openMany fails.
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
        issuer: 'inv-hr-vy-pack10-14388',
        subject: `${tag}-${randomUUID()}`,
        email: `${tag}-${randomUUID().slice(0, 8)}@inv-pack10.test`,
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

  it('Cases 1-2: enforces k-anonymity, complementary suppression, openSealed: false, erased_at IS NULL, cross-year scoping, zero PII, and generic zero-count task staging', async () => {
    const { orgId } = await createOrg(rt, asUser(owner), 'Inv Pack10 Main Org');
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
    expect(readiness.supportedPacks).toContain('contractors_and_recruiting_pipeline_pack');

    const contractorName1 = 'CTV Alpha Private 14388';
    const contractorName2 = 'CTV Beta Private 14388';
    const contractorName3 = 'CTV Gamma Private 14388';
    const contractorNameErased = 'CTV Erased Private 14388';
    const fakeSealedCccd1 = 'ludy:s1:fake-cccd-14388-alpha';
    const fakeSealedCccd2 = 'ludy:s1:fake-cccd-14388-beta';
    const fakeSealedTax1 = 'ludy:s1:fake-tax-14388-alpha';
    const fakeSealedTax2 = 'ludy:s1:fake-tax-14388-beta';
    const fakeSealedBank1 = 'ludy:s1:fake-bank-14388-alpha';
    const fakeSealedBank2 = 'ludy:s1:fake-bank-14388-beta';

    const c1 = randomUUID();
    const c2 = randomUUID();
    const c3 = randomUUID();
    const cErased = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.contractor
         (org_id, id, legal_entity_id, display_name, residency_status, has_tax_code,
          national_id_sealed, tax_code_sealed, bank_account_sealed, status, ended_on, erased_at, created_by)
       VALUES
         ($1, $2, $6, $7, 'resident', true, $11, $12, $13, 'active', NULL, NULL, $17),
         ($1, $3, $6, $8, 'resident', true, $14, $15, $16, 'active', NULL, NULL, $17),
         ($1, $4, $6, $9, 'resident', false, NULL, NULL, NULL, 'active', NULL, NULL, $17),
         ($1, $5, $6, $10, 'resident', false, 'ludy:s1:fake-cccd-erased-14388', 'ludy:s1:fake-tax-erased-14388', NULL, 'ended', '2010-01-01'::date, pg_catalog.now(), $17)`,
      [
        orgId,
        c1,
        c2,
        c3,
        cErased,
        entityId,
        contractorName1,
        contractorName2,
        contractorName3,
        contractorNameErased,
        fakeSealedCccd1,
        fakeSealedTax1,
        fakeSealedBank1,
        fakeSealedCccd2,
        fakeSealedTax2,
        fakeSealedBank2,
        owner,
      ],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.contractor_commitment
         (org_id, id, contractor_id, tax_year, commitment_code, signed_on, estimated_annual_income_below_threshold, status, created_by)
       VALUES
         ($1, $2, $3, $4, '08/CK-TNCN', '2026-01-10'::date, true, 'active', $5)`,
      [orgId, randomUUID(), c1, TAX_YEAR, owner],
    );

    // Case 1: 1 solo draft payout (c1: 10M gross, 0 pit, 10M net) + 2 approved unpaid payouts
    // (c2: 20M/2M/18M, c3: 30M/3M/27M).
    // -> pending directly suppressed, totalUnpaid complementarily suppressed, approvedUnpaid visible.
    const pDraft1 = randomUUID();
    const pApp1 = randomUUID();
    const pApp2 = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.contractor_payout
         (org_id, id, legal_entity_id, contractor_id, payout_month, payout_date, description, cost_function,
          gross_amount, pit_rate, pit_amount, net_amount, status, approved_by, approved_at, payment_method, currency, localization_pack, created_by)
       VALUES
         ($1, $2, $5, $6, $9, '2026-10-05'::date, 'Alpha Draft Secret', 'admin', 10000000, 0, 0, 10000000, 'draft', NULL, NULL, 'bank', 'VND', 'vn', $10),
         ($1, $3, $5, $7, $9, '2026-10-06'::date, 'Beta Approved Secret', 'admin', 20000000, 0.1, 2000000, 18000000, 'approved', $10, pg_catalog.now(), 'bank', 'VND', 'vn', $10),
         ($1, $4, $5, $8, $9, '2026-10-07'::date, 'Gamma Approved Secret', 'admin', 30000000, 0.1, 3000000, 27000000, 'approved', $10, pg_catalog.now(), 'bank', 'VND', 'vn', $10)`,
      [orgId, pDraft1, pApp1, pApp2, entityId, c1, c2, c3, MONTH, owner],
    );

    const openingTitle = 'Secret Senior Engineer 14388';
    const offerTitle = 'Secret Offer Role 14388';
    const candNameStalled = 'Candidate Stalled 14388';
    const candNameScorecard = 'Candidate Scorecard 14388';
    const candNameOffer = 'Candidate Offer 14388';
    const candNameHired = 'Candidate Hired 14388';
    const candNameRejected = 'Candidate Rejected 14388';
    const candNameErased = 'Candidate Erased 14388';
    const candNameErasedHired = 'Candidate Erased Hired 14388';
    const candEmailSecret = 'candidate-secret-14388@example.test';
    const candPhoneSecret = '0912345678';
    const candNoteSecret = 'Interview note with fake CCCD 079099001234';
    const erasedCccdNote = 'Erased CCCD 001099009876';

    const openingId = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.job_opening (org_id, id, legal_entity_id, title, status, created_by)
       VALUES ($1, $2, $3, $4, 'open', $5)`,
      [orgId, openingId, entityId, openingTitle, owner],
    );

    const candStalled = randomUUID();
    const candScorecard = randomUUID();
    const candOffer = randomUUID();
    const candHired = randomUUID();
    const candRejected = randomUUID();
    const candErased = randomUUID();
    const candErasedHired = randomUUID();
    const empHired = randomUUID();
    const empErasedHired = randomUUID();

    const now = new Date();
    const tenDaysAgo = new Date(now.getTime() - 10 * 86_400_000);
    const fiftyHoursAgo = new Date(now.getTime() - 50 * 3_600_000);
    const fortyEightHoursAgo = new Date(now.getTime() - 48 * 3_600_000);
    const offerExpiryIso = addDaysIso(new Date(now.getTime() + 7 * 3_600_000).toISOString().slice(0, 10), 2);

    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_employee (org_id, id, legal_entity_id, display_name, status, created_by)
       VALUES
         ($1, $2, $4, 'Hired Emp 14388', 'active', $5),
         ($1, $3, $4, 'Erased Hired Emp 14388', 'active', $5)`,
      [orgId, empHired, empErasedHired, entityId, owner],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.candidate
         (org_id, id, legal_entity_id, opening_id, source, display_name, email, phone, notes, stage,
          interview_starts_at, interview_ends_at, hired_employee_id, hired_at, erased_at,
          created_at, updated_at, created_by)
       VALUES
         ($1, $2, $9, $10, 'direct', $11, $18, $19, $20, 'screening', NULL, NULL, NULL, NULL, NULL, $22, $22, $25),
         ($1, $3, $9, $10, 'direct', $12, 'sc-14388@example.test', NULL, NULL, 'interview', $23, $24, NULL, NULL, NULL, $22, $22, $25),
         ($1, $4, $9, $10, 'direct', $13, 'of-14388@example.test', NULL, NULL, 'offer', NULL, NULL, NULL, NULL, NULL, $22, $22, $25),
         ($1, $5, $9, $10, 'direct', $14, NULL, NULL, NULL, 'hired', NULL, NULL, $26, pg_catalog.now(), NULL, $22, pg_catalog.now(), $25),
         ($1, $6, $9, $10, 'direct', $15, NULL, NULL, $20, 'rejected', NULL, NULL, NULL, NULL, NULL, $22, pg_catalog.now(), $25),
         ($1, $7, $9, $10, 'direct', $16, NULL, NULL, $21, 'applied', NULL, NULL, NULL, NULL, pg_catalog.now(), $22, pg_catalog.now(), $25),
         ($1, $8, $9, $10, 'direct', $17, NULL, NULL, $21, 'hired', NULL, NULL, $27, pg_catalog.now(), pg_catalog.now(), $22, pg_catalog.now(), $25)`,
      [
        orgId,
        candStalled,
        candScorecard,
        candOffer,
        candHired,
        candRejected,
        candErased,
        candErasedHired,
        entityId,
        openingId,
        candNameStalled,
        candNameScorecard,
        candNameOffer,
        candNameHired,
        candNameRejected,
        candNameErased,
        candNameErasedHired,
        candEmailSecret,
        candPhoneSecret,
        candNoteSecret,
        erasedCccdNote,
        tenDaysAgo,
        fiftyHoursAgo,
        fortyEightHoursAgo,
        owner,
        empHired,
        empErasedHired,
      ],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.job_offer
         (org_id, id, legal_entity_id, candidate_id, opening_id, job_title, offered_base_wage, start_on, expires_on, status, created_by)
       VALUES
         ($1, $2, $3, $4, $5, $6, 25000000, '2026-11-01'::date, $7::date, 'sent', $8)`,
      [orgId, randomUUID(), entityId, candOffer, openingId, offerTitle, offerExpiryIso, owner],
    );

    const res1 = await rt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'contractors_and_recruiting_pipeline_pack', month: MONTH, stageTasks: true, language: 'vi' },
      { actor: asUser(adminA), orgId, idempotencyKey: `inv-p10-c1-${randomUUID().slice(0, 8)}` },
    );

    expect(res1.autoApproved).toBe(0);
    expect(res1.autoTerminated).toBe(0);
    expect(res1.outboundSendsCreated).toBe(0);
    expect(res1.requiresHumanApproval).toBe(true);
    expect(res1.stagedTaskIds).toHaveLength(1);

    assertNoSecrets(
      res1,
      [
        contractorName1,
        contractorName2,
        contractorName3,
        contractorNameErased,
        'ludy:s1:',
        fakeSealedCccd1,
        fakeSealedCccd2,
        fakeSealedTax1,
        fakeSealedTax2,
        fakeSealedBank1,
        fakeSealedBank2,
        'Alpha Draft Secret',
        'Beta Approved Secret',
        'Gamma Approved Secret',
        openingTitle,
        offerTitle,
        candNameStalled,
        candNameScorecard,
        candNameOffer,
        candNameHired,
        candNameRejected,
        candNameErased,
        candNameErasedHired,
        candEmailSecret,
        'sc-14388@example.test',
        'of-14388@example.test',
        candPhoneSecret,
        candNoteSecret,
        '079099001234',
        erasedCccdNote,
        '001099009876',
        c1,
        c2,
        c3,
        cErased,
        pDraft1,
        pApp1,
        pApp2,
        openingId,
        candStalled,
        candScorecard,
        candOffer,
        candHired,
        candRejected,
        candErased,
        candErasedHired,
        empHired,
        empErasedHired,
        '10000000',
        '60000000',
        '25000000',
        '20000000',
        '30000000',
        '18000000',
        '27000000',
      ],
      'Case 1 Pack #10 result',
    );

    const taskRowVi = (
      await adminPool.query<{ title: string; description: string }>(
        `SELECT title, description FROM ludy_kernel.task WHERE org_id = $1 AND id = $2`,
        [orgId, res1.stagedTaskIds[0]!],
      )
    ).rows[0]!;
    expect(taskRowVi.title).not.toMatch(/\d/);
    expect(taskRowVi.description).not.toMatch(/\d/);
    assertNoSecrets(taskRowVi, [contractorName1, candNameStalled, '079099001234', '10000000'], 'Case 1 staged VI task');

    const pack1 = expectPack10(res1);
    expect(pack1.isGlobalPack).toBe(false);
    expect(pack1.currency).toBe('VND');
    expect(pack1.truncated).toBe(false);
    expect(pack1.contractors.activeContractorsCount).toBe(3);
    expect(pack1.contractors.residentActiveCount).toBe(3);
    expect(pack1.contractors.nonResidentActiveCount).toBe(0);
    expect(pack1.contractors.missingTaxCodeCount).toBe(1);
    expect(pack1.contractors.activeCommitment08Count).toBe(1);
    expect(pack1.contractors.missingCommitment08Count).toBe(2);
    expect(pack1.contractors.missingCommitment08WithUnpaidCount).toBe(2);
    expect(pack1.contractors.splitPaymentWarningPayoutCount).toBe(0);
    expect(pack1.contractors.otherCurrencyUnpaidPayoutCount).toBe(0);
    expect(pack1.contractors.erasedContractorsExcludedCount).toBe(1);
    expect(pack1.contractors.qtt052).toEqual({
      taxYear: TAX_YEAR,
      available: true,
      contractorCount: 2,
      residentCount: 2,
      nonResidentCount: 0,
      withCommitment08Count: 0,
      approvedOrPaidPayoutCount: 2,
    });
    expect(pack1.contractors.payouts.pending).toEqual({
      payoutCount: 1,
      contractorCount: 1,
      suppressed: true,
      grossAmount: null,
      pitAmount: null,
      netAmount: null,
    });
    expect(pack1.contractors.payouts.approvedUnpaid).toEqual({
      payoutCount: 2,
      contractorCount: 2,
      suppressed: false,
      grossAmount: '50000000',
      pitAmount: '5000000',
      netAmount: '45000000',
    });
    expect(pack1.contractors.payouts.totalUnpaid).toEqual({
      payoutCount: 3,
      contractorCount: 3,
      suppressed: true,
      grossAmount: null,
      pitAmount: null,
      netAmount: null,
    });

    expect(pack1.recruiting.openRolesCount).toBe(1);
    expect(pack1.recruiting.activeCandidatesCount).toBe(3);
    expect(pack1.recruiting.stages).toEqual({
      applied: 0,
      screening: 1,
      interview: 1,
      offer: 1,
      hired: 1,
      rejected: 1,
    });
    expect(pack1.recruiting.slaOverdueStagesCount).toBe(2);
    expect(pack1.recruiting.slaOverdueScreeningCount).toBe(1);
    expect(pack1.recruiting.slaOverdueInterviewCount).toBe(1);
    expect(pack1.recruiting.overdueScorecardsCount).toBe(1);
    expect(pack1.recruiting.expiringOffersCount).toBe(1);
    expect(pack1.recruiting.acceptedNotHiredOffersCount).toBe(0);
    expect(pack1.recruiting.missingOnboardingCount).toBe(1);
    expect(pack1.recruiting.bottleneckCandidatesCount).toBe(3);
    expect(pack1.recruiting.erasedExcludedCount).toBe(2);
    // Erased hired candidate must NOT lift timeToHire sampleSize from 1 to 2.
    expect(pack1.recruiting.timeToHire).toEqual({
      sampleSize: 1,
      suppressed: true,
      avgDays: null,
      medianDays: null,
    });

    // Verify payout rows remained untouched (zero auto-payout side effects).
    const statusRows = (
      await adminPool.query<{ id: string; status: string }>(
        `SELECT id, status FROM ludy_hr.contractor_payout WHERE org_id = $1`,
        [orgId],
      )
    ).rows;
    expect(statusRows.find((r) => r.id === pDraft1)?.status).toBe('draft');
    expect(statusRows.find((r) => r.id === pApp1)?.status).toBe('approved');
    expect(statusRows.find((r) => r.id === pApp2)?.status).toBe('approved');

    // Case 2a: 2 draft contractors where ONLY c2 has pit > 0 -> per-column k-anonymity masks all
    // three amounts (gross/pit/net) on pending AND complementarily masks totalUnpaid.
    await adminPool.query(
      `INSERT INTO ludy_hr.contractor_payout
         (org_id, id, legal_entity_id, contractor_id, payout_month, payout_date, description, cost_function,
          gross_amount, pit_rate, pit_amount, net_amount, status, payment_method, currency, localization_pack, created_by)
       VALUES
         ($1, $2, $3, $4, $5, '2026-10-08'::date, 'Beta Draft PIT', 'admin', 15000000, 0.1, 1500000, 13500000, 'draft', 'bank', 'VND', 'vn', $6)`,
      [orgId, randomUUID(), entityId, c2, MONTH, owner],
    );
    const res2a = await rt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'contractors_and_recruiting_pipeline_pack', month: MONTH, stageTasks: true, language: 'en' },
      { actor: asUser(owner), orgId, idempotencyKey: `inv-p10-c2a-${randomUUID().slice(0, 8)}` },
    );
    expect(res2a.stagedTaskIds).toHaveLength(1);
    const taskRowEn = (
      await adminPool.query<{ title: string; description: string }>(
        `SELECT title, description FROM ludy_kernel.task WHERE org_id = $1 AND id = $2`,
        [orgId, res2a.stagedTaskIds[0]!],
      )
    ).rows[0]!;
    expect(taskRowEn.title).not.toMatch(/\d/);
    expect(taskRowEn.description).not.toMatch(/\d/);
    assertNoSecrets(taskRowEn, [contractorName1, candNameStalled, '079099001234', '10000000'], 'Case 2a staged EN task');

    const pack2a = expectPack10(res2a);
    expect(pack2a.contractors.payouts.pending).toEqual({
      payoutCount: 2,
      contractorCount: 2,
      suppressed: true,
      grossAmount: null,
      pitAmount: null,
      netAmount: null,
    });
    expect(pack2a.contractors.payouts.approvedUnpaid).toEqual({
      payoutCount: 2,
      contractorCount: 2,
      suppressed: false,
      grossAmount: '50000000',
      pitAmount: '5000000',
      netAmount: '45000000',
    });
    expect(pack2a.contractors.payouts.totalUnpaid).toEqual({
      payoutCount: 4,
      contractorCount: 3,
      suppressed: true,
      grossAmount: null,
      pitAmount: null,
      netAmount: null,
    });
    assertNoSecrets(
      res2a,
      ['1500000', '15000000', '13500000', '25000000', '23500000', '75000000', '6500000', '68500000'],
      'Case 2a per-column PIT suppression',
    );

    // Case 2b: Cross-year unpaid payouts (2025/2027) must not skew 2026 totals, split warnings,
    // other-currency counts, truncation, or suppression thresholds (#14339).
    await adminPool.query(
      `INSERT INTO ludy_hr.contractor_payout
         (org_id, id, legal_entity_id, contractor_id, payout_month, payout_date, description, cost_function,
          gross_amount, pit_rate, pit_amount, net_amount, split_payment_warning, status, approved_by, approved_at, payment_method, currency, localization_pack, created_by)
       VALUES
         ($1, $2, $5, $6, '2025-12', '2025-12-20'::date, 'Prior-year Approved Split', 'admin', 40000000, 0.1, 4000000, 36000000, true, 'approved', $9, pg_catalog.now(), 'bank', 'VND', 'vn', $9),
         ($1, $3, $5, $8, '2027-01', '2027-01-10'::date, 'Next-year Draft VND', 'admin', 25000000, 0.1, 2500000, 22500000, false, 'draft', NULL, NULL, 'bank', 'VND', 'vn', $9),
         ($1, $4, $5, $7, '2027-01', '2027-01-15'::date, 'Next-year Draft USD', 'admin', 500, 0, 0, 500, false, 'draft', NULL, NULL, 'bank', 'USD', 'vn', $9)`,
      [orgId, randomUUID(), randomUUID(), randomUUID(), entityId, c1, c2, c3, owner],
    );
    const res2b = await rt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'contractors_and_recruiting_pipeline_pack', month: MONTH },
      { actor: asUser(owner), orgId, idempotencyKey: `inv-p10-c2b-${randomUUID().slice(0, 8)}` },
    );
    const pack2b = expectPack10(res2b);
    expect(pack2b.contractors.payouts.pending.payoutCount).toBe(2);
    expect(pack2b.contractors.payouts.pending.contractorCount).toBe(2);
    expect(pack2b.contractors.payouts.pending.suppressed).toBe(true);
    expect(pack2b.contractors.payouts.approvedUnpaid.payoutCount).toBe(2);
    expect(pack2b.contractors.payouts.approvedUnpaid.suppressed).toBe(false);
    expect(pack2b.contractors.payouts.approvedUnpaid.grossAmount).toBe('50000000');
    expect(pack2b.contractors.payouts.approvedUnpaid.pitAmount).toBe('5000000');
    expect(pack2b.contractors.payouts.approvedUnpaid.netAmount).toBe('45000000');
    expect(pack2b.contractors.payouts.totalUnpaid.payoutCount).toBe(4);
    expect(pack2b.contractors.payouts.totalUnpaid.suppressed).toBe(true);
    expect(pack2b.contractors.splitPaymentWarningPayoutCount).toBe(0);
    expect(pack2b.contractors.otherCurrencyUnpaidPayoutCount).toBe(0);
    expect(pack2b.truncated).toBe(false);
    assertNoSecrets(
      res2b,
      ['40000000', '90000000', '25000000', '4000000', '36000000', '22500000', '2500000'],
      'Case 2b cross-year payout exclusion',
    );

    // Case 2c: Adding a second non-erased hired candidate lifts timeToHire sampleSize to 2 -> un-suppressed.
    const empHired2 = randomUUID();
    const sixDaysAgo = new Date(now.getTime() - 6 * 86_400_000);
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_employee (org_id, id, legal_entity_id, display_name, status, created_by)
       VALUES ($1, $2, $3, 'Hired Emp 2 14388', 'active', $4)`,
      [orgId, empHired2, entityId, owner],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.candidate
         (org_id, id, legal_entity_id, opening_id, source, display_name, stage, hired_employee_id, hired_at, created_at, updated_at, created_by)
       VALUES ($1, $2, $3, $4, 'direct', 'Candidate Hired 2 14388', 'hired', $5, pg_catalog.now(), $6, pg_catalog.now(), $7)`,
      [orgId, randomUUID(), entityId, openingId, empHired2, sixDaysAgo, owner],
    );
    const res2c = await rt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'contractors_and_recruiting_pipeline_pack', month: MONTH },
      { actor: asUser(owner), orgId, idempotencyKey: `inv-p10-c2c-${randomUUID().slice(0, 8)}` },
    );
    const pack2c = expectPack10(res2c);
    expect(pack2c.recruiting.stages.hired).toBe(2);
    expect(pack2c.recruiting.timeToHire.sampleSize).toBe(2);
    expect(pack2c.recruiting.timeToHire.suppressed).toBe(false);
    expect(pack2c.recruiting.timeToHire.avgDays).toMatch(/^\d+(\.\d+)?$/);
    expect(pack2c.recruiting.timeToHire.medianDays).toMatch(/^\d+(\.\d+)?$/);
    expect(Number(pack2c.recruiting.timeToHire.avgDays)).toBeGreaterThanOrEqual(7.5);
    expect(Number(pack2c.recruiting.timeToHire.avgDays)).toBeLessThanOrEqual(8.5);
    expect(Number(pack2c.recruiting.timeToHire.medianDays)).toBeGreaterThanOrEqual(7.5);
    expect(Number(pack2c.recruiting.timeToHire.medianDays)).toBeLessThanOrEqual(8.5);
  }, 60_000);

  it('Case 3: cascades complementary suppression to all non-empty buckets when totalUnpaid is directly suppressed', async () => {
    const { orgId, entityId, caseOwner } = await createCaseOrg('Inv Pack10 Total Direct Org');
    const d1 = randomUUID();
    const d2 = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.contractor
         (org_id, id, legal_entity_id, display_name, residency_status, has_tax_code, status, created_by)
       VALUES
         ($1, $2, $4, 'Comp Total D1', 'resident', false, 'active', $5),
         ($1, $3, $4, 'Comp Total D2', 'resident', false, 'active', $5)`,
      [orgId, d1, d2, entityId, caseOwner],
    );
    // pending has 2 contractors with pit=0 (not directly suppressed on its own).
    // approvedUnpaid has 2 contractors where only d1 has pit=1700000 (directly suppressed).
    // totalUnpaid therefore has pitContributors=1 (totalDirect=true) -> cascades suppression to pending too.
    await adminPool.query(
      `INSERT INTO ludy_hr.contractor_payout
         (org_id, id, legal_entity_id, contractor_id, payout_month, payout_date, description, cost_function,
          gross_amount, pit_rate, pit_amount, net_amount, status, approved_by, approved_at, payment_method, currency, localization_pack, created_by)
       VALUES
         ($1, $2, $6, $7, $9, '2026-10-02'::date, 'D1 Draft', 'admin', 11000000, 0, 0, 11000000, 'draft', NULL, NULL, 'bank', 'VND', 'vn', $10),
         ($1, $3, $6, $8, $9, '2026-10-03'::date, 'D2 Draft', 'admin', 13000000, 0, 0, 13000000, 'draft', NULL, NULL, 'bank', 'VND', 'vn', $10),
         ($1, $4, $6, $7, $9, '2026-10-04'::date, 'D1 Approved PIT', 'admin', 17000000, 0.1, 1700000, 15300000, 'approved', $10, pg_catalog.now(), 'bank', 'VND', 'vn', $10),
         ($1, $5, $6, $8, $9, '2026-10-05'::date, 'D2 Approved Zero PIT', 'admin', 19000000, 0, 0, 19000000, 'approved', $10, pg_catalog.now(), 'bank', 'VND', 'vn', $10)`,
      [orgId, randomUUID(), randomUUID(), randomUUID(), randomUUID(), entityId, d1, d2, MONTH, caseOwner],
    );

    const res = await rt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'contractors_and_recruiting_pipeline_pack', month: MONTH },
      { actor: asUser(caseOwner), orgId, idempotencyKey: `inv-p10-c3-${randomUUID().slice(0, 8)}` },
    );
    const pack = expectPack10(res);
    expect(pack.contractors.payouts.pending).toEqual({
      payoutCount: 2,
      contractorCount: 2,
      suppressed: true,
      grossAmount: null,
      pitAmount: null,
      netAmount: null,
    });
    expect(pack.contractors.payouts.approvedUnpaid).toEqual({
      payoutCount: 2,
      contractorCount: 2,
      suppressed: true,
      grossAmount: null,
      pitAmount: null,
      netAmount: null,
    });
    expect(pack.contractors.payouts.totalUnpaid).toEqual({
      payoutCount: 4,
      contractorCount: 2,
      suppressed: true,
      grossAmount: null,
      pitAmount: null,
      netAmount: null,
    });
    assertNoSecrets(
      res,
      [
        '11000000',
        '13000000',
        '17000000',
        '1700000',
        '15300000',
        '19000000',
        '24000000',
        '36000000',
        '60000000',
      ],
      'Case 3 total-driven cascading suppression',
    );
  }, 60_000);

  it('Case 4: denies member, viewer, cross-admin, NULL owner, company/member MCP, member_vy, cross-org entity, isolates same-org entities, and handles global mode', async () => {
    const { orgId } = await createOrg(rt, asUser(owner), 'Inv Pack10 RBAC Org');
    const { orgId: otherOrgId } = await createOrg(rt, asUser(otherOwner), 'Inv Pack10 Global Org');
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
       VALUES ($1, $2, 'Inv Pack10 Branch 2', false, $3)`,
      [orgId, entityA2, owner],
    );
    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'admin'), ($1, $3, 'admin'), ($1, $4, 'member'), ($1, $5, 'viewer')`,
      [orgId, adminA, adminB, member, viewer],
    );
    await adminPool.query(`UPDATE ludy_kernel.tenant SET mcp_member_grants = true WHERE org_id = $1`, [orgId]);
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
        { kind: 'contractors_and_recruiting_pipeline_pack', month: MONTH },
        { actor: asUser(member), orgId, idempotencyKey: `inv-p10-mem-${randomUUID().slice(0, 8)}` },
      ),
      403,
    );
    await expectRefused(
      rt.execute(
        HR_VY_OPS_DISPATCH_COMMAND,
        { kind: 'contractors_and_recruiting_pipeline_pack', month: MONTH },
        { actor: asUser(viewer), orgId, idempotencyKey: `inv-p10-vw-${randomUUID().slice(0, 8)}` },
      ),
      403,
    );

    // Cross-admin (403) and NULL owner (409) matching hr_operations_pulse semantics
    await expectRefused(
      rt.execute(
        HR_VY_OPS_DISPATCH_COMMAND,
        { kind: 'contractors_and_recruiting_pipeline_pack', month: MONTH, expectedOwnerUserId: adminA },
        { actor: asUser(adminB), orgId, idempotencyKey: `inv-p10-xa-${randomUUID().slice(0, 8)}` },
      ),
      403,
      'FORBIDDEN',
    );
    await expectRefused(
      rt.execute(
        HR_VY_OPS_DISPATCH_COMMAND,
        { kind: 'contractors_and_recruiting_pipeline_pack', month: MONTH, expectedOwnerUserId: null },
        { actor: asUser(adminA), orgId, idempotencyKey: `inv-p10-null-${randomUUID().slice(0, 8)}` },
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
        { kind: 'contractors_and_recruiting_pipeline_pack', month: MONTH },
        { actor: companyMcp(owner, companyGrantId), orgId, idempotencyKey: `inv-p10-cmcp-${randomUUID().slice(0, 8)}` },
      ),
      403,
      'FORBIDDEN',
    );
    await expectRefused(
      rt.execute(
        HR_VY_OPS_DISPATCH_COMMAND,
        { kind: 'contractors_and_recruiting_pipeline_pack', month: MONTH },
        { actor: memberMcp(owner, memberGrantId), orgId, idempotencyKey: `inv-p10-mmcp-${randomUUID().slice(0, 8)}` },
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
    const vyRt = memberVyRuntime(workerRt, orgId, { agentId: started.agentId, runId: started.runId });
    await expectRefused(vyRt.query(HR_VY_OPS_READINESS_QUERY, {}), 403);
    await expectRefused(
      vyRt.execute(HR_VY_OPS_DISPATCH_COMMAND, {
        kind: 'contractors_and_recruiting_pipeline_pack',
        month: MONTH,
      }),
      403,
    );

    // Cross-org entity refused cleanly with 404
    await expectRefused(
      rt.execute(
        HR_VY_OPS_DISPATCH_COMMAND,
        { kind: 'contractors_and_recruiting_pipeline_pack', month: MONTH, legalEntityId: otherEntityId },
        { actor: asUser(owner), orgId, idempotencyKey: `inv-p10-xorg-${randomUUID().slice(0, 8)}` },
      ),
      404,
      'HR_LEGAL_ENTITY_NOT_FOUND',
    );

    // Same-org multi-entity isolation: owner querying entityA1 sees zero rows from entityA2 and vice versa.
    const cEntity1 = randomUUID();
    const cEntity2 = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.contractor
         (org_id, id, legal_entity_id, display_name, residency_status, has_tax_code, tax_code_sealed, status, created_by)
       VALUES
         ($1, $2, $4, 'Entity A1 CTV 14388', 'resident', true, 'ludy:s1:fake-tax-e1-14388', 'active', $6),
         ($1, $3, $5, 'Entity A2 CTV 14388', 'resident', false, NULL, 'active', $6)`,
      [orgId, cEntity1, cEntity2, entityA1, entityA2, owner],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.contractor_payout
         (org_id, id, legal_entity_id, contractor_id, payout_month, payout_date, description, cost_function,
          gross_amount, pit_rate, pit_amount, net_amount, status, approved_by, approved_at, payment_method, currency, localization_pack, created_by)
       VALUES
         ($1, $2, $3, $4, $5, '2026-10-09'::date, 'Entity A2 Secret Payout', 'admin', 33000000, 0, 0, 33000000, 'approved', $6, pg_catalog.now(), 'bank', 'VND', 'vn', $6)`,
      [orgId, randomUUID(), entityA2, cEntity2, MONTH, owner],
    );
    const resEntity1 = await rt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'contractors_and_recruiting_pipeline_pack', month: MONTH, legalEntityId: entityA1 },
      { actor: asUser(owner), orgId, idempotencyKey: `inv-p10-e1-${randomUUID().slice(0, 8)}` },
    );
    const packEntity1 = expectPack10(resEntity1);
    expect(resEntity1.legalEntityId).toBe(entityA1);
    expect(packEntity1.contractors.activeContractorsCount).toBe(1);
    expect(packEntity1.contractors.missingTaxCodeCount).toBe(0);
    expect(packEntity1.contractors.payouts.approvedUnpaid.payoutCount).toBe(0);
    expect(packEntity1.contractors.payouts.totalUnpaid.payoutCount).toBe(0);
    assertNoSecrets(
      resEntity1,
      ['Entity A2 CTV 14388', 'Entity A2 Secret Payout', '33000000', cEntity1, cEntity2, 'ludy:s1:'],
      'Case 4 entityA1 isolation',
    );
    const resEntity2 = await rt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'contractors_and_recruiting_pipeline_pack', month: MONTH, legalEntityId: entityA2 },
      { actor: asUser(owner), orgId, idempotencyKey: `inv-p10-e2-${randomUUID().slice(0, 8)}` },
    );
    const packEntity2 = expectPack10(resEntity2);
    expect(resEntity2.legalEntityId).toBe(entityA2);
    expect(packEntity2.contractors.activeContractorsCount).toBe(1);
    expect(packEntity2.contractors.missingTaxCodeCount).toBe(1);
    expect(packEntity2.contractors.payouts.approvedUnpaid.payoutCount).toBe(1);
    expect(packEntity2.contractors.payouts.approvedUnpaid.suppressed).toBe(true);
    expect(packEntity2.contractors.payouts.approvedUnpaid.grossAmount).toBeNull();
    assertNoSecrets(
      resEntity2,
      ['Entity A1 CTV 14388', 'Entity A2 Secret Payout', '33000000', cEntity1, cEntity2, 'ludy:s1:'],
      'Case 4 entityA2 isolation',
    );

    // Global pack skips 05-2 and zeroes all three VN-specific 08/CK-TNCN counts even when a
    // commitment and an unpaid payout exist in the global tenant.
    const globalC1 = randomUUID();
    const globalC2 = randomUUID();
    await adminPool.query(
      `UPDATE ludy_kernel.tenant SET localization_pack = 'global', base_currency = 'USD' WHERE org_id = $1`,
      [otherOrgId],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.contractor
         (org_id, id, legal_entity_id, display_name, residency_status, has_tax_code, tax_code_sealed, status, created_by)
       VALUES
         ($1, $2, $4, 'Global Contractor 1 14388', 'resident', false, NULL, 'active', $5),
         ($1, $3, $4, 'Global Contractor 2 14388', 'resident', true, 'ludy:s1:global-tax-14388', 'active', $5)`,
      [otherOrgId, globalC1, globalC2, otherEntityId, otherOwner],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.contractor_commitment
         (org_id, id, contractor_id, tax_year, commitment_code, signed_on, estimated_annual_income_below_threshold, status, created_by)
       VALUES
         ($1, $2, $3, $4, '08/CK-TNCN', '2026-01-10'::date, true, 'active', $5)`,
      [otherOrgId, randomUUID(), globalC2, TAX_YEAR, otherOwner],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.contractor_payout
         (org_id, id, legal_entity_id, contractor_id, payout_month, payout_date, description, cost_function,
          gross_amount, pit_rate, pit_amount, net_amount, status, payment_method, currency, localization_pack, created_by)
       VALUES
         ($1, $2, $3, $4, $5, '2026-10-10'::date, 'Global Draft Payout', 'admin', 12345, 0, 0, 12345, 'draft', 'bank', 'USD', 'global', $6)`,
      [otherOrgId, randomUUID(), otherEntityId, globalC1, MONTH, otherOwner],
    );
    const resGlobal = await rt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'contractors_and_recruiting_pipeline_pack', month: MONTH },
      { actor: asUser(otherOwner), orgId: otherOrgId, idempotencyKey: `inv-p10-glob-${randomUUID().slice(0, 8)}` },
    );
    const globalPack = expectPack10(resGlobal);
    expect(globalPack.isGlobalPack).toBe(true);
    expect(globalPack.currency).toBe('USD');
    expect(globalPack.contractors.activeContractorsCount).toBe(2);
    expect(globalPack.contractors.activeCommitment08Count).toBe(0);
    expect(globalPack.contractors.missingCommitment08Count).toBe(0);
    expect(globalPack.contractors.missingCommitment08WithUnpaidCount).toBe(0);
    expect(globalPack.contractors.missingTaxCodeCount).toBe(1);
    expect(globalPack.contractors.payouts.pending.suppressed).toBe(true);
    expect(globalPack.contractors.payouts.pending.grossAmount).toBeNull();
    expect(globalPack.contractors.qtt052.available).toBe(false);
    expect(resGlobal.summaryVi).not.toContain('08/CK-TNCN');
    expect(resGlobal.summaryEn).not.toContain('08/CK-TNCN');
    assertNoSecrets(resGlobal, ['12345', 'Global Contractor 1 14388', 'Global Contractor 2 14388', 'ludy:s1:'], 'Case 4 global mode');
  }, 60_000);
});
